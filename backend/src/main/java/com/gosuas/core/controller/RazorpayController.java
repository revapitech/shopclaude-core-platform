package com.gosuas.core.controller;

import com.razorpay.Order;
import com.razorpay.Plan;
import com.razorpay.RazorpayClient;
import com.razorpay.Subscription;
import com.razorpay.Utils;
import lombok.extern.slf4j.Slf4j;
import org.json.JSONObject;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

import java.util.HashMap;
import java.util.Map;

@Slf4j
@RestController
@RequestMapping("/api/payment")
public class RazorpayController {

    @Value("${razorpay.key.id}")
    private String keyId;

    @Value("${razorpay.key.secret}")
    private String keySecret;

    // "TEST" or "LIVE" — set via RAZORPAY_MODE env var. Defaults to TEST so local/staging
    // environments can't accidentally charge real cards. Must be set to LIVE in production.
    @Value("${razorpay.mode:TEST}")
    private String razorpayMode;

    // Server-side plan pricing (paise) — single source of truth so the client can't tamper with amounts.
    // STARTER is the current plan. YEARLY = 15 months (12 paid + 3 free).
    // PRO:* entries kept for backward compat so existing LandingPage PRO signup still works;
    // PRO is not offered from the admin upgrade page but is still selectable on the LandingPage.
    private static final Map<String, Integer> PLAN_PRICES_PAISE = Map.of(
            "STARTER:MONTHLY", 99900,   // ₹999
            "STARTER:YEARLY",  958800,  // ₹9,588
            "PRO:MONTHLY",     169900,  // ₹1,699
            "PRO:YEARLY",      1630800  // ₹16,308
    );

    private boolean isTestMode() {
        return !"LIVE".equalsIgnoreCase(razorpayMode);
    }

    /** POST /api/payment/create-order
     *  For plan upgrades: { plan: "STARTER", billingCycle: "MONTHLY"|"YEARLY" } — backend determines the amount.
     *  For other uses:    { amount: rupees (e.g. 299.0) } — amount from body (backward compat). */
    @PostMapping("/create-order")
    public ResponseEntity<Map<String, Object>> createOrder(@RequestBody Map<String, Object> body) {
        try {
            int amountPaise;
            Object planObj  = body.get("plan");
            Object cycleObj = body.get("billingCycle");

            if (planObj != null && cycleObj != null) {
                // Plan upgrade: derive amount server-side — client cannot supply a custom price
                String key = planObj.toString().toUpperCase() + ":" + cycleObj.toString().toUpperCase();
                Integer price = PLAN_PRICES_PAISE.get(key);
                if (price == null) {
                    return ResponseEntity.badRequest()
                            .body(Map.of("error", "Invalid plan or billingCycle"));
                }
                amountPaise = price;
            } else {
                // Generic / backward-compat path: amount from body
                if (body.get("amount") == null) {
                    return ResponseEntity.badRequest().body(Map.of("error", "amount is required"));
                }
                amountPaise = (int) (((Number) body.get("amount")).doubleValue() * 100);
            }

            // Razorpay minimum is 100 paise (₹1)
            if (amountPaise < 100) {
                return ResponseEntity.badRequest()
                        .body(Map.of("error", "Amount must be at least ₹1 (100 paise)"));
            }

            RazorpayClient client = new RazorpayClient(keyId, keySecret);

            JSONObject options = new JSONObject();
            options.put("amount", amountPaise);
            options.put("currency", "INR");
            options.put("receipt", "rcpt_" + System.currentTimeMillis());
            options.put("payment_capture", 1);

            Order order = client.orders.create(options);

            Map<String, Object> res = new HashMap<>();
            res.put("razorpayOrderId", order.get("id").toString());
            res.put("amount", amountPaise);
            res.put("currency", "INR");
            res.put("keyId", keyId);   // PUBLIC key — safe to send to frontend
            res.put("testMode", isTestMode()); // frontend can show a test-mode banner
            return ResponseEntity.ok(res);

        } catch (Exception e) {
            log.error("create-order failed [keyId={}] razorpay.mode={}: {}", keyId, razorpayMode, e.getMessage(), e);
            return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR)
                    .body(Map.of("error", "Failed to create payment order: " + e.getMessage()));
        }
    }

    /** POST /api/payment/create-subscription  { plan: "STARTER" }
     *  Creates a Razorpay plan + subscription for monthly e-mandate (₹999/month). */
    @PostMapping("/create-subscription")
    public ResponseEntity<Map<String, Object>> createSubscription(@RequestBody Map<String, Object> body) {
        try {
            // E-mandate subscriptions are monthly only. STARTER is the only new plan.
            int amountPaise = PLAN_PRICES_PAISE.getOrDefault("STARTER:MONTHLY", 99900);
            String planLabel = "ShopClaude Plan";

            RazorpayClient client = new RazorpayClient(keyId, keySecret);

            // Create Razorpay plan
            JSONObject itemObj = new JSONObject();
            itemObj.put("name", planLabel);
            itemObj.put("amount", amountPaise);
            itemObj.put("unit_amount", amountPaise);
            itemObj.put("currency", "INR");
            itemObj.put("description", planLabel + " - Monthly subscription");

            JSONObject planOpts = new JSONObject();
            planOpts.put("period", "monthly");
            planOpts.put("interval", 1);
            planOpts.put("item", itemObj);

            Plan rzpPlan = client.plans.create(planOpts);
            String planId = rzpPlan.get("id").toString();

            // Create subscription (12 billing cycles, customer can cancel anytime)
            JSONObject subOpts = new JSONObject();
            subOpts.put("plan_id", planId);
            subOpts.put("total_count", 12);
            subOpts.put("quantity", 1);
            subOpts.put("customer_notify", 1);

            Subscription sub = client.subscriptions.create(subOpts);

            Map<String, Object> res = new HashMap<>();
            res.put("subscriptionId", sub.get("id").toString());
            res.put("planId", planId);
            res.put("amount", amountPaise);
            res.put("keyId", keyId);
            res.put("testMode", isTestMode());
            return ResponseEntity.ok(res);

        } catch (Exception e) {
            log.error("create-subscription failed [keyId={}] razorpay.mode={}: {}", keyId, razorpayMode, e.getMessage(), e);
            return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR)
                    .body(Map.of("error", "Failed to create subscription: " + e.getMessage()));
        }
    }

    /** POST /api/payment/verify  { razorpayOrderId, razorpayPaymentId, razorpaySignature } */
    @PostMapping("/verify")
    public ResponseEntity<Map<String, String>> verify(@RequestBody Map<String, String> body) {
        String razorpayOrderId   = body.get("razorpayOrderId");
        String razorpayPaymentId = body.get("razorpayPaymentId");
        String razorpaySignature = body.get("razorpaySignature");

        // Validate all required fields
        if (razorpayOrderId == null || razorpayPaymentId == null || razorpaySignature == null) {
            return ResponseEntity.badRequest()
                    .body(Map.of("error", "razorpayOrderId, razorpayPaymentId and razorpaySignature are required"));
        }

        try {
            // HMAC-SHA256(order_id + "|" + payment_id, KEY_SECRET)
            String payload  = razorpayOrderId + "|" + razorpayPaymentId;
            String expected = Utils.getHash(payload, keySecret);

            if (expected.equals(razorpaySignature)) {
                return ResponseEntity.ok(Map.of("status", "success"));
            } else {
                // Signature mismatch — return 400, do NOT mark as paid
                return ResponseEntity.status(HttpStatus.BAD_REQUEST)
                        .body(Map.of("error", "Payment signature verification failed"));
            }
        } catch (Exception e) {
            return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR)
                    .body(Map.of("error", "Verification error: " + e.getMessage()));
        }
    }
}
