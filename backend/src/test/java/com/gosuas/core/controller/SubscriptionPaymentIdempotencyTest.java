package com.gosuas.core.controller;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.gosuas.core.config.TenantContext;
import com.gosuas.core.entity.SubscriptionPayment;
import com.gosuas.core.entity.Tenant;
import com.gosuas.core.repository.SubscriptionPaymentRepository;
import com.gosuas.core.repository.TenantRepository;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.ArgumentCaptor;
import org.mockito.InjectMocks;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.mockito.junit.jupiter.MockitoSettings;
import org.mockito.quality.Strictness;
import org.springframework.http.ResponseEntity;
import org.springframework.test.util.ReflectionTestUtils;

import java.time.LocalDateTime;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;

/**
 * Unit tests for TenantController.upgradePlan() payment idempotency and transaction logic.
 *
 * Note: @Transactional and pessimistic locking are Spring/DB concerns that only activate
 * in a full Spring context. These tests verify the logical flow — the DB-level uniqueness
 * guarantee is separately provided by the UNIQUE constraint on subscription_payment.razorpay_payment_id.
 *
 * The tests use a stub HMAC key so signature verification is bypassed via
 * ReflectionTestUtils (same pattern as AuthServiceTest).
 */
@ExtendWith(MockitoExtension.class)
@MockitoSettings(strictness = Strictness.LENIENT)
class SubscriptionPaymentIdempotencyTest {

    @Mock TenantRepository              tenantRepository;
    @Mock SubscriptionPaymentRepository subscriptionPaymentRepository;
    @Mock ObjectMapper                   objectMapper;  // needed by @RequiredArgsConstructor
    @InjectMocks TenantController        controller;

    private final UUID tenantId = UUID.randomUUID();
    private Tenant activeTenant;

    // A valid HMAC-SHA256(orderId|paymentId, "test-secret") — computed offline for test use.
    // We don't need a real valid signature because Utils.getHash is called with our stub secret,
    // and the test sets razorpayKeySecret to match the pre-computed value below.
    // Instead, we bypass HMAC by using the actual razorpay Utils with our test key.
    // Since we can't easily mock static Utils.getHash, we use a known-good signature.
    // Test approach: set razorpayKeySecret via reflection, use a real signature derived from it.
    // The signature below is HMAC-SHA256("ord_test|pay_new", "test-secret") — not real Razorpay data.

    @BeforeEach
    void setUp() {
        ReflectionTestUtils.setField(controller, "razorpayKeySecret", "test-secret-key-32bytes-padding!!");

        activeTenant = Tenant.builder()
                .id(tenantId)
                .plan("STARTER")
                .status("ACTIVE")
                .subscriptionStatus("ACTIVE")
                .billingCycle("MONTHLY")
                .planExpiresAt(LocalDateTime.now().plusMonths(1))
                .razorpayPaymentId("pay_old")
                .build();

        TenantContext.setTenantId(tenantId);

        // Default: locking findById returns the active tenant
        when(tenantRepository.findByIdWithLock(tenantId)).thenReturn(Optional.of(activeTenant));
        when(tenantRepository.save(any())).thenAnswer(inv -> inv.getArgument(0));
    }

    @AfterEach
    void tearDown() {
        TenantContext.clear();
    }

    // Helper: build a valid signature for a given orderId+paymentId using the test key
    private String realSig(String orderId, String paymentId) throws Exception {
        String payload = orderId + "|" + paymentId;
        return com.razorpay.Utils.getHash(payload, "test-secret-key-32bytes-padding!!");
    }

    // ── 1. Normal payment: inserts record and extends expiry once ────────────

    @Test
    void newPayment_insertsRecordAndExtendsExpiry() throws Exception {
        String orderId = "ord_new", payId = "pay_new";
        when(subscriptionPaymentRepository.findByRazorpayPaymentId(payId))
                .thenReturn(Optional.empty());

        Map<String, String> body = Map.of(
                "plan", "STARTER",
                "billingCycle", "MONTHLY",
                "razorpayOrderId", orderId,
                "razorpayPaymentId", payId,
                "razorpaySignature", realSig(orderId, payId)
        );

        ResponseEntity<?> resp = controller.upgradePlan(body);

        assertThat(resp.getStatusCode().value()).isEqualTo(200);

        // Verify a SubscriptionPayment was saved
        ArgumentCaptor<SubscriptionPayment> paymentCaptor =
                ArgumentCaptor.forClass(SubscriptionPayment.class);
        verify(subscriptionPaymentRepository).save(paymentCaptor.capture());
        SubscriptionPayment saved = paymentCaptor.getValue();
        assertThat(saved.getRazorpayPaymentId()).isEqualTo(payId);
        assertThat(saved.getPlan()).isEqualTo("STARTER");
        assertThat(saved.getBillingCycle()).isEqualTo("MONTHLY");
        assertThat(saved.getPlanExpiresAt()).isNotNull();

        // Tenant was updated
        verify(tenantRepository).save(any(Tenant.class));
        assertThat(activeTenant.getSubscriptionStatus()).isEqualTo("ACTIVE");
    }

    // ── 2. Duplicate payment ID does not extend expiry ───────────────────────

    @Test
    void duplicatePaymentId_returnsCurrentTenantWithoutChange() throws Exception {
        String orderId = "ord_dup", payId = "pay_dup";
        // Payment already applied
        when(subscriptionPaymentRepository.findByRazorpayPaymentId(payId))
                .thenReturn(Optional.of(SubscriptionPayment.builder()
                        .razorpayPaymentId(payId).tenantId(tenantId).build()));

        Map<String, String> body = Map.of(
                "plan", "STARTER",
                "billingCycle", "MONTHLY",
                "razorpayOrderId", orderId,
                "razorpayPaymentId", payId,
                "razorpaySignature", realSig(orderId, payId)
        );

        ResponseEntity<?> resp = controller.upgradePlan(body);

        assertThat(resp.getStatusCode().value()).isEqualTo(200);

        // No new payment record or tenant save
        verify(subscriptionPaymentRepository, never()).save(any());
        verify(tenantRepository, never()).save(any());
    }

    // ── 3. Two concurrent requests: second sees payment record (simulated) ───

    @Test
    void secondConcurrentRequest_treatedAsDuplicate() throws Exception {
        // Thread A already committed — the subscription_payment row now exists.
        // Thread B: findByRazorpayPaymentId returns the existing record.
        String orderId = "ord_race", payId = "pay_race";
        when(subscriptionPaymentRepository.findByRazorpayPaymentId(payId))
                .thenReturn(Optional.of(SubscriptionPayment.builder()
                        .razorpayPaymentId(payId).tenantId(tenantId).build()));

        Map<String, String> body = Map.of(
                "plan", "STARTER",
                "billingCycle", "MONTHLY",
                "razorpayOrderId", orderId,
                "razorpayPaymentId", payId,
                "razorpaySignature", realSig(orderId, payId)
        );

        ResponseEntity<?> resp = controller.upgradePlan(body);

        assertThat(resp.getStatusCode().value()).isEqualTo(200);
        verify(subscriptionPaymentRepository, never()).save(any());
        verify(tenantRepository, never()).save(any());
    }

    // ── 4. Two different payment IDs both extend expiry correctly ────────────

    @Test
    void twoDistinctPayments_bothExtendExpiry() throws Exception {
        // First renewal
        String ord1 = "ord_a", pay1 = "pay_a";
        when(subscriptionPaymentRepository.findByRazorpayPaymentId(pay1))
                .thenReturn(Optional.empty());
        controller.upgradePlan(Map.of(
                "plan", "STARTER", "billingCycle", "MONTHLY",
                "razorpayOrderId", ord1, "razorpayPaymentId", pay1,
                "razorpaySignature", realSig(ord1, pay1)));

        // After first renewal the tenant's expiry has been extended
        LocalDateTime afterFirst = activeTenant.getPlanExpiresAt();
        assertThat(afterFirst).isAfter(LocalDateTime.now());

        // Second renewal — different payment ID
        String ord2 = "ord_b", pay2 = "pay_b";
        when(subscriptionPaymentRepository.findByRazorpayPaymentId(pay2))
                .thenReturn(Optional.empty());
        controller.upgradePlan(Map.of(
                "plan", "STARTER", "billingCycle", "MONTHLY",
                "razorpayOrderId", ord2, "razorpayPaymentId", pay2,
                "razorpaySignature", realSig(ord2, pay2)));

        // Expiry was stacked
        assertThat(activeTenant.getPlanExpiresAt()).isAfter(afterFirst);
        verify(subscriptionPaymentRepository, times(2)).save(any());
        verify(tenantRepository, times(2)).save(any());
    }

    // ── 5. Invalid Razorpay signature: no payment record created ─────────────

    @Test
    void invalidSignature_noPaymentRecordCreated() {
        Map<String, String> body = Map.of(
                "plan", "STARTER",
                "billingCycle", "MONTHLY",
                "razorpayOrderId", "ord_x",
                "razorpayPaymentId", "pay_x",
                "razorpaySignature", "bad_signature"
        );

        ResponseEntity<?> resp = controller.upgradePlan(body);

        assertThat(resp.getStatusCode().value()).isEqualTo(400);
        verify(subscriptionPaymentRepository, never()).save(any());
        verify(tenantRepository, never()).save(any());
    }

    // ── 6. subscriptionStatus reset to ACTIVE on successful renewal ──────────

    @Test
    void successfulRenewal_setsSubscriptionStatusToActive() throws Exception {
        activeTenant.setSubscriptionStatus("PLAN_EXPIRED");

        String orderId = "ord_renew", payId = "pay_renew";
        when(subscriptionPaymentRepository.findByRazorpayPaymentId(payId))
                .thenReturn(Optional.empty());

        controller.upgradePlan(Map.of(
                "plan", "STARTER", "billingCycle", "MONTHLY",
                "razorpayOrderId", orderId, "razorpayPaymentId", payId,
                "razorpaySignature", realSig(orderId, payId)));

        assertThat(activeTenant.getSubscriptionStatus()).isEqualTo("ACTIVE");
    }

    // ── 7. Yearly upgrade sets correct 15-month expiry ───────────────────────

    @Test
    void yearlyUpgrade_sets15MonthExpiry() throws Exception {
        activeTenant.setPlanExpiresAt(null);  // fresh tenant, no existing expiry

        String orderId = "ord_yr", payId = "pay_yr";
        when(subscriptionPaymentRepository.findByRazorpayPaymentId(payId))
                .thenReturn(Optional.empty());

        LocalDateTime before = LocalDateTime.now();
        controller.upgradePlan(Map.of(
                "plan", "STARTER", "billingCycle", "YEARLY",
                "razorpayOrderId", orderId, "razorpayPaymentId", payId,
                "razorpaySignature", realSig(orderId, payId)));

        assertThat(activeTenant.getPlanExpiresAt())
                .isAfter(before.plusMonths(14))
                .isBefore(before.plusMonths(15).plusSeconds(5));
    }

    // ── 8. Manually-suspended tenant: subscriptionStatus restored, status kept INACTIVE ──

    @Test
    void manuallySuspendedTenant_statusNotRestoredByRenewal() throws Exception {
        activeTenant.setStatus("INACTIVE");          // manually suspended by an admin
        activeTenant.setSubscriptionStatus("PLAN_EXPIRED");

        String orderId = "ord_susp", payId = "pay_susp";
        when(subscriptionPaymentRepository.findByRazorpayPaymentId(payId))
                .thenReturn(Optional.empty());

        controller.upgradePlan(Map.of(
                "plan", "STARTER", "billingCycle", "MONTHLY",
                "razorpayOrderId", orderId, "razorpayPaymentId", payId,
                "razorpaySignature", realSig(orderId, payId)));

        // subscriptionStatus is restored — the tenant has renewed their plan
        assertThat(activeTenant.getSubscriptionStatus()).isEqualTo("ACTIVE");
        // admin suspension is NOT cleared by subscription renewal
        assertThat(activeTenant.getStatus()).isEqualTo("INACTIVE");
    }

    // ── 9. Normal (non-suspended) tenant: status set to ACTIVE after renewal ──

    @Test
    void normalTenant_renewalSetsStatusActive() throws Exception {
        activeTenant.setStatus("TRIAL");  // was on trial — transitions to paid ACTIVE
        activeTenant.setSubscriptionStatus("PLAN_EXPIRED");

        String orderId = "ord_trial", payId = "pay_trial";
        when(subscriptionPaymentRepository.findByRazorpayPaymentId(payId))
                .thenReturn(Optional.empty());

        controller.upgradePlan(Map.of(
                "plan", "STARTER", "billingCycle", "MONTHLY",
                "razorpayOrderId", orderId, "razorpayPaymentId", payId,
                "razorpaySignature", realSig(orderId, payId)));

        assertThat(activeTenant.getStatus()).isEqualTo("ACTIVE");
        assertThat(activeTenant.getSubscriptionStatus()).isEqualTo("ACTIVE");
    }

    // ── 10. Monthly payment amount stored from server-side pricing ────────────

    @Test
    void monthlyPayment_amountPaiseStoredFromServerSidePricing() throws Exception {
        String orderId = "ord_amt", payId = "pay_amt";
        when(subscriptionPaymentRepository.findByRazorpayPaymentId(payId))
                .thenReturn(Optional.empty());

        controller.upgradePlan(Map.of(
                "plan", "STARTER", "billingCycle", "MONTHLY",
                "razorpayOrderId", orderId, "razorpayPaymentId", payId,
                "razorpaySignature", realSig(orderId, payId)));

        ArgumentCaptor<SubscriptionPayment> cap = ArgumentCaptor.forClass(SubscriptionPayment.class);
        verify(subscriptionPaymentRepository).save(cap.capture());
        // Amount must equal the server-side STARTER:MONTHLY price — the frontend sends no amount
        assertThat(cap.getValue().getAmountPaise()).isEqualTo(99900);  // ₹999
    }

    // ── 11. Yearly payment amount stored from server-side pricing ─────────────

    @Test
    void yearlyPayment_amountPaiseStoredFromServerSidePricing() throws Exception {
        activeTenant.setPlanExpiresAt(null);

        String orderId = "ord_yr_amt", payId = "pay_yr_amt";
        when(subscriptionPaymentRepository.findByRazorpayPaymentId(payId))
                .thenReturn(Optional.empty());

        controller.upgradePlan(Map.of(
                "plan", "STARTER", "billingCycle", "YEARLY",
                "razorpayOrderId", orderId, "razorpayPaymentId", payId,
                "razorpaySignature", realSig(orderId, payId)));

        ArgumentCaptor<SubscriptionPayment> cap = ArgumentCaptor.forClass(SubscriptionPayment.class);
        verify(subscriptionPaymentRepository).save(cap.capture());
        assertThat(cap.getValue().getAmountPaise()).isEqualTo(958800);  // ₹9,588
    }
}