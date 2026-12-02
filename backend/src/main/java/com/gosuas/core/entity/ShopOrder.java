package com.gosuas.core.entity;

import jakarta.persistence.*;
import lombok.*;
import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.util.List;
import java.util.UUID;

@Entity
@Table(name = "shop_order")
@Getter @Setter @NoArgsConstructor @AllArgsConstructor @Builder
public class ShopOrder {

    @Id
    @GeneratedValue(strategy = GenerationType.UUID)
    private UUID id;

    @Column(name = "tenant_id")
    private UUID tenantId;

    private String orderNo;
    private String customerName;
    private String customerPhone;

    private String houseNo;
    private String street;
    private String city;
    private String pincode;
    private String state;
    private String country;

    private BigDecimal totalAmount;
    private String status;
    private LocalDateTime createdAt;

    private String razorpayOrderId;
    private String razorpayPaymentId;
    private String paymentStatus;

    // Opportunistic link to the logged-in StorefrontCustomer at checkout time (nullable —
    // checkout remains guest-friendly; orders placed without login, or before this field
    // existed, fall back to matching on customerPhone instead — see ShopOrderRepository).
    @Column(name = "customer_id")
    private UUID customerId;

    // ── Cancellation (set only when status == "CANCELLED") ──────────────────────
    @Column(name = "cancellation_reason")
    private String cancellationReason;

    @Column(name = "cancellation_remarks", columnDefinition = "TEXT")
    private String cancellationRemarks;

    @Column(name = "cancelled_by_role")
    private String cancelledByRole; // CUSTOMER | ADMIN

    @Column(name = "cancelled_by_user_id")
    private UUID cancelledByUserId; // StorefrontCustomer.id or platform_user.id, per role above

    @Column(name = "cancelled_at")
    private LocalDateTime cancelledAt;

    // Idempotency guard so a retried/duplicate cancel request never restores stock twice.
    // columnDefinition gives a DB-level default for any BRAND NEW environment/table — it does
    // NOT retroactively change an already-existing column (ddl-auto:update only adds missing
    // columns/tables, it doesn't alter existing ones), so an environment that already had this
    // column added as nullable still needs the one-time backfill — see LegacyDataRepair.
    @Column(name = "stock_restored", nullable = false, columnDefinition = "boolean default false")
    private boolean stockRestored;

    // ── Refund (set only for prepaid orders that were cancelled) ────────────────
    @Column(name = "refund_status")
    private String refundStatus; // PENDING | INITIATED | PROCESSING | COMPLETED | FAILED

    @Column(name = "refund_amount")
    private BigDecimal refundAmount;

    @Column(name = "refund_reference_id")
    private String refundReferenceId; // Razorpay refund id

    @OneToMany(mappedBy = "order", cascade = CascadeType.ALL, fetch = FetchType.EAGER)
    private List<ShopOrderItem> items;

    @PrePersist
    public void prePersist() {
        this.createdAt = LocalDateTime.now();
        if (this.status == null) this.status = "PENDING";
        if (this.country == null || this.country.isBlank()) this.country = "India";
    }
}
