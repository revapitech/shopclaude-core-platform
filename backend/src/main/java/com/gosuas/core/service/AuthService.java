package com.gosuas.core.service;

import com.gosuas.core.dto.LoginRequest;
import com.gosuas.core.dto.LoginResponse;
import com.gosuas.core.dto.SignupRequest;
import com.gosuas.core.entity.Tenant;
import com.gosuas.core.entity.User;
import com.gosuas.core.repository.TenantRepository;
import com.gosuas.core.repository.UserRepository;
import com.gosuas.core.util.JwtUtil;
import com.razorpay.Utils;
import jakarta.transaction.Transactional;
import lombok.RequiredArgsConstructor;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;

import java.time.LocalDateTime;
import java.util.regex.Pattern;

@Service
@RequiredArgsConstructor
public class AuthService {

    private final TenantRepository tenantRepository;
    private final UserRepository userRepository;
    private final PasswordEncoder passwordEncoder;
    private final JwtUtil jwtUtil;
    @Value("${razorpay.key.secret}")
    private String razorpayKeySecret;

    // Letters/spaces (plus apostrophe/hyphen for names like "O'Brien" or "Anne-Marie");
    // must start with a letter so digit-only or symbol-only input is rejected.
    private static final Pattern NAME_PATTERN = Pattern.compile("^[A-Za-z][A-Za-z '-]{1,}$");
    private static final Pattern EMAIL_PATTERN = Pattern.compile("^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$");
    private static final Pattern PHONE_PATTERN = Pattern.compile("^[6-9]\\d{9}$");
    private static final Pattern PASSWORD_PATTERN =
            Pattern.compile("^(?=.*[A-Z])(?=.*[a-z])(?=.*\\d)(?=.*[^A-Za-z0-9]).{8,}$");

    public LoginResponse login(LoginRequest request) {
        String subdomain = request.subdomain() != null ? request.subdomain().trim().toLowerCase() : "";

        // Super-admin login (subdomain = "admin", no tenant)
        if ("admin".equals(subdomain)) {
            User admin = userRepository.findByEmailAndRole(request.email(), "SUPERADMIN")
                    .orElseThrow(() -> new IllegalArgumentException("Invalid credentials"));
            if (!passwordEncoder.matches(request.password(), admin.getPasswordHash())) {
                throw new IllegalArgumentException("Invalid credentials");
            }
            String token = jwtUtil.generate(admin.getId(), null, "SUPERADMIN", null);
            return new LoginResponse(token, admin.getName(), "SUPERADMIN", "ShopClaude Platform", "admin");
        }

        Tenant tenant = tenantRepository.findBySubdomain(subdomain)
                .orElseThrow(() -> new IllegalArgumentException("Shop not found"));

        User user = userRepository.findByEmailAndTenantId(request.email(), tenant.getId())
                .orElseThrow(() -> new IllegalArgumentException("Invalid email or password"));

        if (!passwordEncoder.matches(request.password(), user.getPasswordHash())) {
            throw new IllegalArgumentException("Invalid email or password");
        }


        String token = jwtUtil.generate(user.getId(), tenant.getId(), user.getRole(), tenant.getSubdomain());
        return new LoginResponse(token, user.getName(), user.getRole(), tenant.getName(), tenant.getSubdomain());
    }

    @Transactional
    public LoginResponse signup(SignupRequest request) {
        String ownerName  = request.ownerName() != null ? request.ownerName().trim() : "";
        String ownerEmail = request.ownerEmail() != null ? request.ownerEmail().trim() : "";
        String phoneNumber = request.phoneNumber() != null ? request.phoneNumber().trim() : "";
        String password    = request.password() != null ? request.password() : "";

        if (!NAME_PATTERN.matcher(ownerName).matches()) {
            throw new IllegalArgumentException("Enter a valid name (letters and spaces, minimum 2 characters).");
        }
        if (!EMAIL_PATTERN.matcher(ownerEmail).matches()) {
            throw new IllegalArgumentException("Enter a valid email address.");
        }
        if (!phoneNumber.isEmpty() && !PHONE_PATTERN.matcher(phoneNumber).matches()) {
            throw new IllegalArgumentException("Enter a valid 10-digit mobile number starting with 6-9.");
        }
        if (!PASSWORD_PATTERN.matcher(password).matches()) {
            throw new IllegalArgumentException(
                    "Password must be at least 8 characters and include an uppercase letter, a lowercase letter, a number, and a special character.");
        }

        if (tenantRepository.existsBySubdomain(request.subdomain().toLowerCase())) {
            throw new IllegalArgumentException("Subdomain '" + request.subdomain() + "' is already taken");
        }
        if (userRepository.existsByEmail(ownerEmail)) {
            throw new IllegalArgumentException("An account with this email already exists.");
        }
        if (!phoneNumber.isEmpty() && tenantRepository.existsByPhoneNumber(phoneNumber)) {
            throw new IllegalArgumentException("An account with this phone number already exists.");
        }

        String plan = (request.plan() != null && !request.plan().isBlank()) ? request.plan().toUpperCase() : "FREE";

        // Verify Razorpay payment for paid plans
        String paymentId = null;
        String subscriptionId = null;
        if ("STARTER".equals(plan) || "PRO".equals(plan)) {
            try {
                if (request.razorpaySubscriptionId() != null && !request.razorpaySubscriptionId().isBlank()) {
                    // E-mandate: verify subscription payment signature
                    String payload = request.razorpayPaymentId() + "|" + request.razorpaySubscriptionId();
                    String expected = Utils.getHash(payload, razorpayKeySecret);
                    if (!expected.equals(request.razorpaySignature())) {
                        throw new IllegalArgumentException("Payment verification failed");
                    }
                    paymentId = request.razorpayPaymentId();
                    subscriptionId = request.razorpaySubscriptionId();
                } else {
                    // One-time payment: verify order payment signature
                    String payload = request.razorpayOrderId() + "|" + request.razorpayPaymentId();
                    String expected = Utils.getHash(payload, razorpayKeySecret);
                    if (!expected.equals(request.razorpaySignature())) {
                        throw new IllegalArgumentException("Payment verification failed");
                    }
                    paymentId = request.razorpayPaymentId();
                }
            } catch (IllegalArgumentException e) {
                throw e;
            } catch (Exception e) {
                throw new IllegalArgumentException("Payment verification error: " + e.getMessage());
            }
        }

        String normalizedCycle = normalizeBillingCycle(request.billingCycle());
        Tenant tenant = Tenant.builder()
                .name(request.shopName())
                .subdomain(request.subdomain().toLowerCase())
                .ownerEmail(ownerEmail)
                .phoneNumber(phoneNumber.isEmpty() ? null : phoneNumber)
                .plan(plan)
                .status("ACTIVE")
                .customDomain(request.customDomain())
                .razorpayPaymentId(paymentId)
                .razorpaySubscriptionId(subscriptionId)
                .planExpiresAt(computePlanExpiry(plan, normalizedCycle))
                .billingCycle(("FREE".equals(plan)) ? null : normalizedCycle)
                .build();
        tenantRepository.save(tenant);

        User user = User.builder()
                .tenantId(tenant.getId())
                .email(ownerEmail)
                .passwordHash(passwordEncoder.encode(password))
                .role("OWNER")
                .name(ownerName)
                .build();
        userRepository.save(user);

        String token = jwtUtil.generate(user.getId(), tenant.getId(), user.getRole(), tenant.getSubdomain());
        return new LoginResponse(token, user.getName(), user.getRole(), tenant.getName(), tenant.getSubdomain());
    }

    // ── Billing helpers ───────────────────────────────────────────────────────

    /** Returns "YEARLY" if the input is "YEARLY" (case-insensitive), otherwise "MONTHLY". */
    static String normalizeBillingCycle(String billingCycle) {
        return "YEARLY".equalsIgnoreCase(billingCycle) ? "YEARLY" : "MONTHLY";
    }

    /**
     * Computes the plan expiry for a new subscription.
     * FREE plan → no expiry.
     * MONTHLY → now + 1 month.
     * YEARLY  → now + 15 months (12 paid + 3 free).
     */
    static LocalDateTime computePlanExpiry(String plan, String billingCycle) {
        if (!"STARTER".equals(plan) && !"PRO".equals(plan)) return null;
        return "YEARLY".equals(billingCycle)
                ? LocalDateTime.now().plusMonths(15)
                : LocalDateTime.now().plusMonths(1);
    }
}
