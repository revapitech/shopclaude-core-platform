package com.gosuas.core.controller;

import com.gosuas.core.service.CustomerAuthService;
import lombok.RequiredArgsConstructor;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

import java.util.Map;

/**
 * Public endpoints for storefront customer OTP authentication.
 * No JWT required — these are open to anonymous users.
 */
@RestController
@RequestMapping("/api/public/customer-auth")
@RequiredArgsConstructor
public class CustomerAuthController {

    private final CustomerAuthService customerAuthService;

    /**
     * POST /api/public/customer-auth/send-otp
     * Body: { "phone": "9876543210", "subdomain": "myshop" }
     */
    @PostMapping("/send-otp")
    public ResponseEntity<Map<String, String>> sendOtp(@RequestBody Map<String, String> body) {
        String phone = body.getOrDefault("phone", "").trim();
        String subdomain = body.getOrDefault("subdomain", "").trim().toLowerCase();
        customerAuthService.sendOtp(phone, subdomain);
        return ResponseEntity.ok(Map.of("message", "OTP sent successfully."));
    }

    /**
     * POST /api/public/customer-auth/verify-otp
     * Body: { "phone": "9876543210", "otp": "123456", "subdomain": "myshop" }
     * Returns: { token, customerId, phone, name, subdomain }
     */
    @PostMapping("/verify-otp")
    public ResponseEntity<Map<String, Object>> verifyOtp(@RequestBody Map<String, String> body) {
        String phone = body.getOrDefault("phone", "").trim();
        String otp = body.getOrDefault("otp", "").trim();
        String subdomain = body.getOrDefault("subdomain", "").trim().toLowerCase();
        Map<String, Object> result = customerAuthService.verifyOtp(phone, otp, subdomain);
        return ResponseEntity.ok(result);
    }
}