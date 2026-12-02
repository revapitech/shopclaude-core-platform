package com.gosuas.core.repository;

import com.gosuas.core.entity.Tenant;
import jakarta.persistence.LockModeType;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Lock;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

import java.time.LocalDateTime;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

public interface TenantRepository extends JpaRepository<Tenant, UUID> {
    Optional<Tenant> findBySubdomain(String subdomain);
    boolean existsBySubdomain(String subdomain);
    boolean existsByPhoneNumber(String phoneNumber);

    /**
     * Loads a tenant with a pessimistic write lock (SELECT … FOR UPDATE).
     * Used by upgradePlan() so that concurrent duplicate payment requests are
     * serialised at the DB level: the second request waits for the first to commit,
     * then sees the subscription_payment record and returns idempotently.
     */
    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("SELECT t FROM Tenant t WHERE t.id = :id")
    Optional<Tenant> findByIdWithLock(@Param("id") UUID id);

    /**
     * Returns all paid tenants whose subscription has lapsed past the given cutoff
     * and are not already marked PLAN_EXPIRED.
     * Called by PlanExpiryScheduler — cutoff = now minus grace period.
     */
    @Query("SELECT t FROM Tenant t WHERE t.plan IN ('STARTER', 'PRO') " +
           "AND t.planExpiresAt IS NOT NULL AND t.planExpiresAt < :cutoff " +
           "AND (t.subscriptionStatus IS NULL OR t.subscriptionStatus != 'PLAN_EXPIRED')")
    List<Tenant> findExpiredPaidTenants(@Param("cutoff") LocalDateTime cutoff);
}
