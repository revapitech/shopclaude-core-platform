package com.gosuas.core.entity;

import jakarta.persistence.*;
import lombok.*;
import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.util.UUID;

/**
 * Vendor-facing notification feed — currently only ORDER_CANCELLED, but "type" is kept
 * generic so other admin-facing events can reuse this table instead of each inventing
 * their own read/unread + bell infrastructure.
 */
@Entity
@Table(name = "order_notification")
@Getter @Setter @NoArgsConstructor @AllArgsConstructor @Builder
public class OrderNotification {

    @Id
    @GeneratedValue(strategy = GenerationType.UUID)
    private UUID id;

    @Column(name = "tenant_id", nullable = false)
    private UUID tenantId;

    @Column(name = "order_id", nullable = false)
    private UUID orderId;

    @Column(nullable = false)
    private String type; // ORDER_CANCELLED (only type today)

    @Column(name = "order_no")
    private String orderNo;

    @Column(name = "customer_name")
    private String customerName;

    @Column(name = "cancellation_reason")
    private String cancellationReason;

    private BigDecimal amount;

    @Column(name = "is_read", nullable = false, columnDefinition = "boolean default false")
    private boolean read;

    @Column(name = "created_at", updatable = false)
    private LocalDateTime createdAt;

    @PrePersist
    void prePersist() {
        if (createdAt == null) createdAt = LocalDateTime.now();
    }
}
