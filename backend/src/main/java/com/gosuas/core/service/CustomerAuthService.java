package com.gosuas.core.service;

import com.gosuas.core.entity.StorefrontCustomer;
import com.gosuas.core.repository.CustomerOtpRepository;
import com.gosuas.core.repository.StorefrontCustomerRepository;
import com.gosuas.core.repository.TenantRepository;
import com.gosuas.core.util.JwtUtil;
import jakarta.transaction.Transactional;
import lombok.RequiredArgsConstructor;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.stereotype.Service;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.time.Duration;
import java.time.LocalDateTime;
import java.util.HexFormat;
import java.util.Map;
import java.util.UUID;

@Service
@RequiredArgsConstructor
public class CustomerAuthService {

    private static final int OTP_VALIDITY_MINUTES = 5;
    private static final int RESEND_COOLDOWN_SECONDS = 60;
    private static final int MAX_ATTEMPTS = 5;
    private static final SecureRandom SECURE_RANDOM = new SecureRandom();

    private final TenantRepository tenantRepository;
    private final StorefrontCustomerRepository customerRepository;
    private final CustomerOtpRepository otpRepository;
    private final WhatsAppService whatsAppService;
    private final JwtUtil jwtUtil;

    // Keyed hash secret for OTPs — a DB leak alone can't be brute-forced into real OTPs since
    // the key never lives in the database. Falls back to jwt.secret so no extra mandatory
    // config is required, but a dedicated OTP_HASH_SECRET is recommended in production.
    @Value("${otp.hash-secret:${jwt.secret}}")
    private String otpHashSecret;

    /**
     * Normalizes and validates the phone number, enforces the resend cooldown, generates a new
     * OTP, stores it as a keyed hash, and dispatches it over WhatsApp — all atomically, so
     * concurrent/duplicate requests for the same number can't 409 or send two live OTPs.
     */
    @Transactional
    public void sendOtp(String rawPhone, String subdomain) {
        String phone = normalizePhone(rawPhone);
        if (!phone.matches("\\d{10}")) {
            throw new IllegalArgumentException("Enter a valid 10-digit mobile number.");
        }

        UUID tenantId = resolveTenantId(subdomain);

        String otp = generateOtp();
        LocalDateTime now = LocalDateTime.now();
        int written = otpRepository.upsertOtp(
                UUID.randomUUID(),
                tenantId,
                phone,
                hashOtp(otp),
                now.plusMinutes(OTP_VALIDITY_MINUTES),
                now,
                now.minusSeconds(RESEND_COOLDOWN_SECONDS));

        if (written == 0) {
            long remaining = otpRepository.findByTenantIdAndPhone(tenantId, phone)
                    .map(existing -> RESEND_COOLDOWN_SECONDS - Duration.between(existing.getCreatedAt(), now).getSeconds())
                    .filter(r -> r > 0)
                    .orElse((long) RESEND_COOLDOWN_SECONDS);
            throw new IllegalStateException("Please wait " + remaining + " seconds before requesting a new OTP.");
        }

        // Runs inside the same transaction: if WhatsApp delivery fails, the OTP write above
        // rolls back too, so a customer never ends up rate-limited by an OTP they never received.
        whatsAppService.sendOtp(phone, otp);
    }

    /**
     * Verifies the OTP, creates or loads the customer account, and returns a JWT.
     * @return map with token, customerId, name, phone, subdomain
     */
    @Transactional
    public Map<String, Object> verifyOtp(String rawPhone, String otp, String subdomain) {
        String phone = normalizePhone(rawPhone);
        if (!phone.matches("\\d{10}")) {
            throw new IllegalArgumentException("Enter a valid 10-digit mobile number.");
        }

        UUID tenantId = resolveTenantId(subdomain);

        var record = otpRepository.findByTenantIdAndPhone(tenantId, phone)
                .orElseThrow(() -> new IllegalArgumentException("No OTP found for this number. Please request a new one."));

        if (LocalDateTime.now().isAfter(record.getExpiresAt())) {
            otpRepository.deleteByIdNow(record.getId());
            throw new IllegalArgumentException("OTP has expired. Please request a new one.");
        }

        if (record.getAttemptCount() >= MAX_ATTEMPTS) {
            otpRepository.deleteByIdNow(record.getId());
            throw new IllegalArgumentException("Too many incorrect attempts. Please request a new OTP.");
        }

        if (!matchesOtp(otp, record.getOtpHash())) {
            otpRepository.incrementAttempt(record.getId());
            int remaining = MAX_ATTEMPTS - (record.getAttemptCount() + 1);
            throw new IllegalArgumentException("Incorrect OTP. " + remaining + " attempt(s) remaining.");
        }

        // OTP verified — delete it so it cannot be reused
        otpRepository.delete(record);

        StorefrontCustomer customer = findOrCreateCustomer(tenantId, phone);

        String token = jwtUtil.generateCustomer(customer.getId(), tenantId, subdomain);

        return Map.of(
                "token", token,
                "customerId", customer.getId().toString(),
                "phone", customer.getPhone(),
                "name", customer.getName() != null ? customer.getName() : "",
                "subdomain", subdomain
        );
    }

    /**
     * Loads the existing customer for (tenantId, phone), or creates one — only ever reached
     * after OTP verification above. Concurrent verify-otp calls for the same brand-new number
     * can both pass the findBy check before either commits; the loser's insert then hits the
     * tenant_id+phone unique constraint, so we just re-read and return the winner's row instead
     * of surfacing a duplicate-account error.
     */
    private StorefrontCustomer findOrCreateCustomer(UUID tenantId, String phone) {
        var existing = customerRepository.findByTenantIdAndPhone(tenantId, phone);
        if (existing.isPresent()) return existing.get();

        try {
            return customerRepository.save(
                    StorefrontCustomer.builder()
                            .tenantId(tenantId)
                            .phone(phone)
                            .build());
        } catch (DataIntegrityViolationException e) {
            return customerRepository.findByTenantIdAndPhone(tenantId, phone)
                    .orElseThrow(() -> e);
        }
    }

    private UUID resolveTenantId(String subdomain) {
        return tenantRepository.findBySubdomain(subdomain.toLowerCase())
                .map(t -> t.getId())
                .orElseThrow(() -> new IllegalArgumentException("Shop not found."));
    }

    /**
     * Strips spaces/punctuation and a leading country code (+91 / 91 / 0) so "9876543210",
     * "+91 98765 43210", "91-9876543210" and "09876543210" all normalize to the same 10-digit
     * number used consistently for storage and lookups.
     */
    public String normalizePhone(String raw) {
        if (raw == null) return "";
        String digits = raw.replaceAll("\\D", "");
        if (digits.length() == 12 && digits.startsWith("91")) {
            digits = digits.substring(2);
        } else if (digits.length() == 11 && digits.startsWith("0")) {
            digits = digits.substring(1);
        }
        return digits;
    }

    private String generateOtp() {
        return String.format("%06d", SECURE_RANDOM.nextInt(1_000_000));
    }

    private String hashOtp(String otp) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(otpHashSecret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            return HexFormat.of().formatHex(mac.doFinal(otp.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception e) {
            throw new IllegalStateException("Failed to hash OTP", e);
        }
    }

    private boolean matchesOtp(String otp, String storedHash) {
        return MessageDigest.isEqual(hashOtp(otp).getBytes(StandardCharsets.UTF_8), storedHash.getBytes(StandardCharsets.UTF_8));
    }
}
