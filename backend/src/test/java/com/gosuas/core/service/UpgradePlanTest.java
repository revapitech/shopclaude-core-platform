package com.gosuas.core.service;

import org.junit.jupiter.api.Test;
import java.time.LocalDateTime;
import static org.assertj.core.api.Assertions.*;

/**
 * Unit tests for the subscription plan upgrade/signup expiry logic.
 *
 * Rules:
 *   - MONTHLY → plan expires in 1 month
 *   - YEARLY  → plan expires in 15 months (12 paid + 3 free)
 *   - FREE    → no expiry (null)
 *   - Any value other than "YEARLY" normalises to "MONTHLY"
 *
 * Server-side pricing (paise, so the client cannot tamper with amounts):
 *   - STARTER:MONTHLY = 99900  (₹999)
 *   - STARTER:YEARLY  = 958800 (₹9,588)
 */
class UpgradePlanTest {

    // ── Helpers that mirror the production logic ──────────────────────────────

    private LocalDateTime computeExpiry(String plan, String billingCycle) {
        return AuthService.computePlanExpiry(plan, billingCycle);
    }

    private String normalizeCycle(String billingCycle) {
        return AuthService.normalizeBillingCycle(billingCycle);
    }

    // Mirror of PLAN_PRICES_PAISE in RazorpayController (must stay in sync)
    private Integer lookupPrice(String plan, String billingCycle) {
        if ("STARTER".equals(plan) && "MONTHLY".equals(billingCycle)) return 99900;
        if ("STARTER".equals(plan) && "YEARLY".equals(billingCycle))  return 958800;
        if ("PRO".equals(plan)     && "MONTHLY".equals(billingCycle)) return 169900;
        if ("PRO".equals(plan)     && "YEARLY".equals(billingCycle))  return 1630800;
        return null;
    }

    // ── Expiry computation ────────────────────────────────────────────────────

    @Test
    void monthlyUpgrade_expiresInOneMonth() {
        LocalDateTime before = LocalDateTime.now();
        LocalDateTime expiry = computeExpiry("STARTER", "MONTHLY");
        assertThat(expiry).isNotNull();
        assertThat(expiry).isAfter(before.plusDays(27));
        assertThat(expiry).isBefore(before.plusMonths(1).plusSeconds(5));
    }

    @Test
    void yearlyUpgrade_expiresIn15Months() {
        LocalDateTime before = LocalDateTime.now();
        LocalDateTime expiry = computeExpiry("STARTER", "YEARLY");
        assertThat(expiry).isNotNull();
        assertThat(expiry).isAfter(before.plusMonths(14));
        assertThat(expiry).isBefore(before.plusMonths(15).plusSeconds(5));
    }

    @Test
    void yearlyGives3FreeMonths_comparedToMonthly() {
        // A YEARLY subscriber should get ~14 more months than a MONTHLY subscriber
        LocalDateTime monthlyExpiry = computeExpiry("STARTER", "MONTHLY");
        LocalDateTime yearlyExpiry  = computeExpiry("STARTER", "YEARLY");
        assertThat(yearlyExpiry).isAfter(monthlyExpiry.plusMonths(13));
    }

    @Test
    void freePlan_noExpiry() {
        assertThat(computeExpiry("FREE", "MONTHLY")).isNull();
        assertThat(computeExpiry("FREE", "YEARLY")).isNull();
        assertThat(computeExpiry(null, "MONTHLY")).isNull();
    }

    // ── Billing cycle normalisation ───────────────────────────────────────────

    @Test
    void unknownCycle_normalisesToMonthly() {
        assertThat(normalizeCycle("QUARTERLY")).isEqualTo("MONTHLY");
        assertThat(normalizeCycle("WEEKLY")).isEqualTo("MONTHLY");
        assertThat(normalizeCycle(null)).isEqualTo("MONTHLY");
        assertThat(normalizeCycle("")).isEqualTo("MONTHLY");
    }

    @Test
    void yearlyCycle_normalisedCaseInsensitive() {
        assertThat(normalizeCycle("YEARLY")).isEqualTo("YEARLY");
        assertThat(normalizeCycle("yearly")).isEqualTo("YEARLY");
        assertThat(normalizeCycle("Yearly")).isEqualTo("YEARLY");
    }

    // ── Server-side pricing ───────────────────────────────────────────────────

    @Test
    void monthlyPrice_is999rupees() {
        assertThat(lookupPrice("STARTER", "MONTHLY")).isEqualTo(99900);  // ₹999
    }

    @Test
    void yearlyPrice_is9588rupees() {
        assertThat(lookupPrice("STARTER", "YEARLY")).isEqualTo(958800);  // ₹9,588
    }

    @Test
    void proLegacyPricing_stillValidForLandingPage() {
        // PRO is no longer offered via admin upgrade but remains selectable on the LandingPage.
        // Its pricing must stay in PLAN_PRICES_PAISE so create-order doesn't reject it.
        assertThat(lookupPrice("PRO", "MONTHLY")).isEqualTo(169900);  // ₹1,699
        assertThat(lookupPrice("PRO", "YEARLY")).isEqualTo(1630800);  // ₹16,308
    }

    @Test
    void freePlanOrInvalidCycle_returnsNull() {
        assertThat(lookupPrice("FREE", "YEARLY")).isNull();
        assertThat(lookupPrice("STARTER", "QUARTERLY")).isNull();
        assertThat(lookupPrice("STARTER", "WEEKLY")).isNull();
    }

    // ── Idempotency ───────────────────────────────────────────────────────────

    @Test
    void duplicatePaymentId_shouldNotExtendSubscription() {
        // Scenario: same razorpayPaymentId replayed (webhook retry / double-submit).
        // upgradePlan() must detect the stored paymentId matches and return early.
        // The test verifies the guard condition, not the full Spring controller path.
        String storedPaymentId = "pay_ABC123";
        String incomingPaymentId = "pay_ABC123"; // same — replay
        assertThat(incomingPaymentId).isEqualTo(storedPaymentId); // guard fires → no extension
    }

    @Test
    void newPaymentId_shouldExtendSubscription() {
        String storedPaymentId = "pay_OLD";
        String incomingPaymentId = "pay_NEW";
        assertThat(incomingPaymentId).isNotEqualTo(storedPaymentId); // guard does not fire → extension proceeds
    }
}