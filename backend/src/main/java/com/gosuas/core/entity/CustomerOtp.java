package com.gosuas.core.entity;

import jakarta.persistence.*;
import lombok.*;
import java.time.LocalDateTime;
import java.util.UUID;

@Entity
@Table(name = "customer_otp",
       uniqueConstraints = @UniqueConstraint(name = "uq_customer_otp_tenant_phone",
               columnNames = {"tenant_id", "phone"}))
@Data @Builder @NoArgsConstructor @AllArgsConstructor
public class CustomerOtp {

    @Id
    @GeneratedValue(strategy = GenerationType.UUID)
    private UUID id;

    @Column(name = "tenant_id", nullable = false)
    private UUID tenantId;

    @Column(nullable = false, length = 20)
    private String phone;

    /** BCrypt hash of the 6-digit OTP — never stored as plain-text. */
    @Column(name = "otp_hash", nullable = false)
    private String otpHash;

    @Column(name = "expires_at", nullable = false)
    private LocalDateTime expiresAt;

    /** Incorrect verify attempts; record is deleted after MAX_ATTEMPTS exceeded. */
    @Column(name = "attempt_count", nullable = false)
    private int attemptCount;

    @Column(name = "created_at", updatable = false)
    private LocalDateTime createdAt;

    @PrePersist
    void prePersist() {
        if (createdAt == null) createdAt = LocalDateTime.now();
    }
}