package com.gosuas.core.service;

import com.gosuas.core.entity.Tenant;
import com.gosuas.core.repository.TenantRepository;
import jakarta.transaction.Transactional;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.time.LocalDateTime;
import java.time.ZoneId;
import java.util.List;

/**
 * Nightly scheduler that marks STARTER / PRO tenants as PLAN_EXPIRED
 * when their planExpiresAt has passed the grace period.
 *
 * Grace period: 3 days — tenants keep access for 3 days after the nominal
 * expiry to handle payment delays and billing retries.
 *
 * FREE tenants and legacy tenants with null planExpiresAt are never touched.
 * Manual-suspension status (tenant.status) is never modified here.
 */
@Slf4j
@Component
@RequiredArgsConstructor
public class PlanExpiryScheduler {

    static final int GRACE_PERIOD_DAYS = 3;

    private final TenantRepository tenantRepository;

    /**
     * Runs daily at 02:00 IST. Finds all paid tenants whose planExpiresAt
     * is earlier than (now - grace period) and sets subscriptionStatus = PLAN_EXPIRED.
     */
    @Scheduled(cron = "0 0 2 * * *", zone = "Asia/Kolkata")
    @Transactional
    public void markExpiredSubscriptions() {
        LocalDateTime cutoff = LocalDateTime.now(ZoneId.of("Asia/Kolkata"))
                .minusDays(GRACE_PERIOD_DAYS);

        List<Tenant> expired = tenantRepository.findExpiredPaidTenants(cutoff);
        if (expired.isEmpty()) {
            log.debug("[PlanExpiryScheduler] No tenants to expire.");
            return;
        }

        for (Tenant t : expired) {
            t.setSubscriptionStatus("PLAN_EXPIRED");
        }
        tenantRepository.saveAll(expired);
        log.info("[PlanExpiryScheduler] Marked {} tenant(s) as PLAN_EXPIRED (cutoff={})",
                expired.size(), cutoff);
    }
}