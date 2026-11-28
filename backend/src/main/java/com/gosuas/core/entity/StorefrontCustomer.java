package com.gosuas.core.entity;

import jakarta.persistence.*;
import lombok.*;
import java.time.LocalDateTime;
import java.util.UUID;

@Entity
@Table(name = "storefront_customer",
       uniqueConstraints = @UniqueConstraint(name = "uq_storefront_customer_tenant_phone",
               columnNames = {"tenant_id", "phone"}))
@Data @Builder @NoArgsConstructor @AllArgsConstructor
public class StorefrontCustomer {

    @Id
    @GeneratedValue(strategy = GenerationType.UUID)
    private UUID id;

    @Column(name = "tenant_id", nullable = false)
    private UUID tenantId;

    @Column(nullable = false, length = 20)
    private String phone;

    private String name;

    @Column(name = "created_at", updatable = false)
    private LocalDateTime createdAt;

    @PrePersist
    void prePersist() {
        if (createdAt == null) createdAt = LocalDateTime.now();
    }
}
