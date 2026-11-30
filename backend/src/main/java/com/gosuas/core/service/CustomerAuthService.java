package com.gosuas.core.service;

import com.gosuas.core.entity.CustomerOtp;
import com.gosuas.core.entity.StorefrontCustomer;
import com.gosuas.core.repository.CustomerOtpRepository;
import com.gosuas.core.repository.StorefrontCustomerRepository;
import com.gosuas.core.repository.TenantRepository;
import com.gosuas.core.util.JwtUtil;
import jakarta.transaction.Transactional;
import lombok.RequiredArgsConstructor;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;

import java.security.SecureRandom;
import java.time.LocalDateTime;
import java.util.Map;
import java.util.UUID;

@Service
@RequiredArgsConstructor
public class CustomerAuthService {

    private static final int OTP_VALIDITY_MINUTES = 10;
    private static final int RESEND_COOLDOWN_SECONDS = 60;
    private static final int MAX_ATTEMPTS = 5;
    private static final SecureRandom SECURE_RANDOM = new SecureRandom();

    private final TenantRepository tenantRepository;
    private final StorefrontCustomerRepository customerRepository;
    private final CustomerOtpRepository otpRepository;
    private final PasswordEncoder passwordEncoder;
    private final SmsService smsService;
    private final JwtUtil jwtUtil;

    /**
     * Validates the phone number, enforces resend cooldown, generates a new OTP,
     * stores it hashed, and dispatches the SMS.
     */
    @Transactional
    public void sendOtp(String phone, String subdomain) {
        if (!phone.matches("\\d{10}")) {
            throw new IllegalArgumentException("Enter a valid 10-digit mobile number.");
        }

        UUID tenantId = resolveTenantId(subdomain);

        // Enforce resend cooldown
        otpRepository.findByTenantIdAndPhone(tenantId, phone).ifPresent(existing -> {
            long secondsSinceCreated = java.time.Duration.between(existing.getCreatedAt(), LocalDateTime.now()).getSeconds();
            if (secondsSinceCreated < RESEND_COOLDOWN_SECONDS) {
                long remaining = RESEND_COOLDOWN_SECONDS - secondsSinceCreated;
                throw new IllegalStateException("Please wait " + remaining + " seconds before requesting a new OTP.");
            }
        });

        // Replace any existing OTP for this phone+tenant
        otpRepository.deleteByTenantIdAndPhone(tenantId, phone);

        String otp = generateOtp();
        CustomerOtp record = CustomerOtp.builder()
                .tenantId(tenantId)
                .phone(phone)
                .otpHash(passwordEncoder.encode(otp))
                .expiresAt(LocalDateTime.now().plusMinutes(OTP_VALIDITY_MINUTES))
                .attemptCount(0)
                .build();
        otpRepository.save(record);

        smsService.sendOtp(phone, otp);
    }

    /**
     * Verifies the OTP, creates or loads the customer account, and returns a JWT.
     * @return map with token, customerId, name, phone, subdomain
     */
    @Transactional
    public Map<String, Object> verifyOtp(String phone, String otp, String subdomain) {
        if (!phone.matches("\\d{10}")) {
            throw new IllegalArgumentException("Enter a valid 10-digit mobile number.");
        }

        UUID tenantId = resolveTenantId(subdomain);

        CustomerOtp record = otpRepository.findByTenantIdAndPhone(tenantId, phone)
                .orElseThrow(() -> new IllegalArgumentException("No OTP found for this number. Please request a new one."));

        if (LocalDateTime.now().isAfter(record.getExpiresAt())) {
            otpRepository.delete(record);
            throw new IllegalArgumentException("OTP has expired. Please request a new one.");
        }

        if (record.getAttemptCount() >= MAX_ATTEMPTS) {
            otpRepository.delete(record);
            throw new IllegalArgumentException("Too many incorrect attempts. Please request a new OTP.");
        }

        if (!passwordEncoder.matches(otp, record.getOtpHash())) {
            record.setAttemptCount(record.getAttemptCount() + 1);
            otpRepository.save(record);
            int remaining = MAX_ATTEMPTS - record.getAttemptCount();
            throw new IllegalArgumentException("Incorrect OTP. " + remaining + " attempt(s) remaining.");
        }

        // OTP verified — delete it so it cannot be reused
        otpRepository.delete(record);

        // Find or create storefront customer account
        StorefrontCustomer customer = customerRepository.findByTenantIdAndPhone(tenantId, phone)
                .orElseGet(() -> customerRepository.save(
                        StorefrontCustomer.builder()
                                .tenantId(tenantId)
                                .phone(phone)
                                .build()
                ));

        String token = jwtUtil.generateCustomer(customer.getId(), tenantId, subdomain);

        return Map.of(
                "token", token,
                "customerId", customer.getId().toString(),
                "phone", customer.getPhone(),
                "name", customer.getName() != null ? customer.getName() : "",
                "subdomain", subdomain
        );
    }

    private UUID resolveTenantId(String subdomain) {
        return tenantRepository.findBySubdomain(subdomain.toLowerCase())
                .map(t -> t.getId())
                .orElseThrow(() -> new IllegalArgumentException("Shop not found."));
    }

    private String generateOtp() {
        return String.format("%06d", SECURE_RANDOM.nextInt(1_000_000));
    }
}