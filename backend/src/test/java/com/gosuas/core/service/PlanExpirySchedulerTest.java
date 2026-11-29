package com.gosuas.core.service;

import com.gosuas.core.entity.Tenant;
import com.gosuas.core.repository.TenantRepository;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.ArgumentCaptor;
import org.mockito.InjectMocks;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;

import java.time.LocalDateTime;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.argThat;
import static org.mockito.Mockito.*;

@ExtendWith(MockitoExtension.class)
class PlanExpirySchedulerTest {

    @Mock TenantRepository tenantRepository;
    @InjectMocks PlanExpiryScheduler scheduler;

    // ── 1. Expired paid tenants are marked PLAN_EXPIRED ──────────────────────

    @Test
    void markExpiredSubscriptions_setsStatusOnExpiredTenants() {
        Tenant t1 = Tenant.builder().id(UUID.randomUUID()).plan("STARTER")
                .planExpiresAt(LocalDateTime.now().minusDays(10)).build();
        Tenant t2 = Tenant.builder().id(UUID.randomUUID()).plan("STARTER")
                .planExpiresAt(LocalDateTime.now().minusDays(5)).build();

        when(tenantRepository.findExpiredPaidTenants(any())).thenReturn(List.of(t1, t2));

        scheduler.markExpiredSubscriptions();

        assertThat(t1.getSubscriptionStatus()).isEqualTo("PLAN_EXPIRED");
        assertThat(t2.getSubscriptionStatus()).isEqualTo("PLAN_EXPIRED");
        verify(tenantRepository).saveAll(List.of(t1, t2));
    }

    // ── 2. No tenants to expire → saveAll is not called ──────────────────────

    @Test
    void markExpiredSubscriptions_noExpiredTenants_doesNotSave() {
        when(tenantRepository.findExpiredPaidTenants(any())).thenReturn(List.of());

        scheduler.markExpiredSubscriptions();

        verify(tenantRepository, never()).saveAll(anyList());
    }

    // ── 3. Cutoff is now minus GRACE_PERIOD_DAYS ─────────────────────────────

    @Test
    void markExpiredSubscriptions_cutoffIncludesGracePeriod() {
        when(tenantRepository.findExpiredPaidTenants(any())).thenReturn(List.of());

        LocalDateTime before = LocalDateTime.now();
        scheduler.markExpiredSubscriptions();
        LocalDateTime after = LocalDateTime.now();

        // The cutoff passed to the query must be (now - GRACE_PERIOD_DAYS)
        @SuppressWarnings("unchecked")
        ArgumentCaptor<LocalDateTime> cutoffCaptor = ArgumentCaptor.forClass(LocalDateTime.class);
        verify(tenantRepository).findExpiredPaidTenants(cutoffCaptor.capture());
        LocalDateTime cutoff = cutoffCaptor.getValue();

        LocalDateTime expectedMin = before.minusDays(PlanExpiryScheduler.GRACE_PERIOD_DAYS + 1);
        LocalDateTime expectedMax = after.minusDays(PlanExpiryScheduler.GRACE_PERIOD_DAYS - 1);
        assertThat(cutoff).isAfter(expectedMin).isBefore(expectedMax);
    }

    // ── 4. Repository query correctly excludes FREE / null-expiry tenants ─────
    //     (Verified via the JPQL query on TenantRepository — the scheduler passes the
    //      result directly, so we verify only that it passes the right cutoff and saves.)

    @Test
    void markExpiredSubscriptions_onlyAffectsReturnedTenants() {
        // Scheduler must not query for FREE or null-expiry tenants itself —
        // that filtering is in the TenantRepository query.
        // We verify the scheduler doesn't do extra filtering on the returned list.
        Tenant expired = Tenant.builder().id(UUID.randomUUID()).plan("STARTER")
                .planExpiresAt(LocalDateTime.now().minusDays(5)).build();
        when(tenantRepository.findExpiredPaidTenants(any())).thenReturn(List.of(expired));

        scheduler.markExpiredSubscriptions();

        verify(tenantRepository).saveAll(argThat(list -> {
            @SuppressWarnings("unchecked")
            List<Tenant> tenants = (List<Tenant>) list;
            return tenants.size() == 1 && "PLAN_EXPIRED".equals(tenants.get(0).getSubscriptionStatus());
        }));
    }

    // ── 5. PRO tenant also expires correctly ─────────────────────────────────

    @Test
    void markExpiredSubscriptions_proTenantWithExpiry_isMarked() {
        Tenant pro = Tenant.builder().id(UUID.randomUUID()).plan("PRO")
                .planExpiresAt(LocalDateTime.now().minusDays(4)).build();
        when(tenantRepository.findExpiredPaidTenants(any())).thenReturn(List.of(pro));

        scheduler.markExpiredSubscriptions();

        assertThat(pro.getSubscriptionStatus()).isEqualTo("PLAN_EXPIRED");
    }
}