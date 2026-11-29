package com.gosuas.core.entity;

import jakarta.persistence.*;
import lombok.*;

import java.time.LocalDateTime;
import java.util.UUID;

/**
 * Audit record for every successfully applied subscription payment.
 *
 * The UNIQUE constraint on razorpay_payment_id is the database-level idempotency
 * guard: if two concurrent upgrade-plan requests arrive with the same payment ID,
 * only one INSERT succeeds. The pessimistic write lock on the Tenant row ensures the
 * second request sees the inserted record and returns the current state without
 * extending the subscription again.
 */
@Entity
@Table(name = "subscription_payment")
@Getter @Setter @NoArgsConstructor @AllArgsConstructor @Builder
public class SubscriptionPayment {

    @Id
    @GeneratedValue(strategy = GenerationType.UUID)
    private UUID id;

    @Column(name = "tenant_id", nullable = false)
    private UUID tenantId;

    /** Razorpay payment ID — unique across all tenants; prevents duplicate application. */
    @Column(name = "razorpay_payment_id", nullable = false, unique = true, length = 64)
    private String razorpayPaymentId;

    @Column(name = "razorpay_order_id", length = 64)
    private String razorpayOrderId;

    @Column(name = "plan", length = 20)
    private String plan;

    @Column(name = "billing_cycle", length = 10)
    private String billingCycle;

    /** Amount in paise charged for this payment. Nullable — not known for legacy records. */
    @Column(name = "amount_paise")
    private Integer amountPaise;

    /** Timestamp when this payment was applied and the subscription was extended. */
    @Column(name = "applied_at", nullable = false)
    private LocalDateTime appliedAt;

    /** Snapshot of planExpiresAt set on the tenant at the time of this payment. */
    @Column(name = "plan_expires_at")
    private LocalDateTime planExpiresAt;
}