package com.gosuas.core.repository;

import com.gosuas.core.entity.OrderNotification;
import org.springframework.data.domain.Page;
import org.springframework.data.domain.Pageable;
import org.springframework.data.jpa.repository.JpaRepository;

import java.util.Optional;
import java.util.UUID;

public interface OrderNotificationRepository extends JpaRepository<OrderNotification, UUID> {
    Page<OrderNotification> findByTenantIdOrderByCreatedAtDesc(UUID tenantId, Pageable pageable);
    long countByTenantIdAndReadFalse(UUID tenantId);
    Optional<OrderNotification> findByIdAndTenantId(UUID id, UUID tenantId);
    boolean existsByTenantIdAndOrderIdAndType(UUID tenantId, UUID orderId, String type);

    // Bulk mark-all-read, scoped to tenant so one vendor can never touch another's rows.
    @org.springframework.data.jpa.repository.Modifying
    @org.springframework.data.jpa.repository.Query(
            "UPDATE OrderNotification n SET n.read = true WHERE n.tenantId = :tenantId AND n.read = false")
    int markAllRead(@org.springframework.data.repository.query.Param("tenantId") UUID tenantId);
}
