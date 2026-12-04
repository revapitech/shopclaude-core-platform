package com.gosuas.core.controller;

import com.gosuas.core.service.CustomerAuthService;
import com.gosuas.core.service.WhatsAppService;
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
    private final WhatsAppService whatsAppService;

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

    /**
     * GET /api/public/customer-auth/dev-otp?phone=9876543210
     * Local-testing convenience only — returns 404 unless WhatsApp delivery is currently
     * running in dev-fallback mode (no real credentials configured, not a production profile),
     * in which case it returns the OTP that was just logged instead of sent. Never returns
     * anything once real WHATSAPP_ACCESS_TOKEN/WHATSAPP_PHONE_NUMBER_ID are set, or in prod.
     */
    @GetMapping("/dev-otp")
    public ResponseEntity<Map<String, String>> devOtp(@RequestParam String phone) {
        String normalized = customerAuthService.normalizePhone(phone);
        return whatsAppService.peekDevOtp(normalized)
                .map(otp -> ResponseEntity.ok(Map.of("otp", otp)))
                .orElseGet(() -> ResponseEntity.notFound().build());
    }
}