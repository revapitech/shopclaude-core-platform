package com.gosuas.core.config;

import com.gosuas.core.entity.Tenant;
import com.gosuas.core.repository.TenantRepository;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.InjectMocks;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

import java.time.LocalDateTime;
import java.util.Optional;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.*;

/**
 * Unit tests for TenantPlanInterceptor.
 *
 * Path exclusions (e.g. /api/tenant/upgrade-plan) are configured in WebConfig and are
 * not exercised here — the interceptor never receives those requests in production.
 * What is tested is the interceptor's decision logic given a tenant's plan state.
 */
@ExtendWith(MockitoExtension.class)
class TenantPlanInterceptorTest {

    @Mock TenantRepository tenantRepository;
    @InjectMocks TenantPlanInterceptor interceptor;

    private final UUID tenantId = UUID.randomUUID();
    private MockHttpServletRequest  request;
    private MockHttpServletResponse response;

    @BeforeEach
    void setUp() {
        request  = new MockHttpServletRequest("GET", "/api/products");
        response = new MockHttpServletResponse();
        TenantContext.setTenantId(tenantId);
    }

    @AfterEach
    void tearDown() {
        TenantContext.clear();
    }

    // ── 1. Expired STARTER tenant is blocked ─────────────────────────────────

    @Test
    void expiredStarterTenant_isBlocked() throws Exception {
        Tenant tenant = Tenant.builder()
                .id(tenantId).plan("STARTER")
                .planExpiresAt(LocalDateTime.now().minusDays(10))
                .subscriptionStatus("PLAN_EXPIRED")
                .build();
        when(tenantRepository.findById(tenantId)).thenReturn(Optional.of(tenant));

        boolean proceed = interceptor.preHandle(request, response, null);

        assertThat(proceed).isFalse();
        assertThat(response.getStatus()).isEqualTo(402);
        assertThat(response.getContentAsString()).contains("PLAN_EXPIRED");
    }

    // ── 2. FREE tenant is not blocked ────────────────────────────────────────

    @Test
    void freeTenant_isNotBlocked() throws Exception {
        Tenant tenant = Tenant.builder()
                .id(tenantId).plan("FREE")
                .planExpiresAt(null)
                .subscriptionStatus(null)
                .build();
        when(tenantRepository.findById(tenantId)).thenReturn(Optional.of(tenant));

        boolean proceed = interceptor.preHandle(request, response, null);

        assertThat(proceed).isTrue();
        assertThat(response.getStatus()).isEqualTo(200);
    }

    // ── 3. Legacy PRO tenant with null planExpiresAt is not blocked ───────────

    @Test
    void legacyProTenant_nullExpiry_isNotBlocked() throws Exception {
        Tenant tenant = Tenant.builder()
                .id(tenantId).plan("PRO")
                .planExpiresAt(null)      // legacy — no expiry set
                .subscriptionStatus(null)
                .build();
        when(tenantRepository.findById(tenantId)).thenReturn(Optional.of(tenant));

        boolean proceed = interceptor.preHandle(request, response, null);

        assertThat(proceed).isTrue();
        assertThat(response.getStatus()).isEqualTo(200);
    }

    // ── 4. Active STARTER tenant (future expiry) is not blocked ─────────────

    @Test
    void activeStarterTenant_futureExpiry_isNotBlocked() throws Exception {
        Tenant tenant = Tenant.builder()
                .id(tenantId).plan("STARTER")
                .planExpiresAt(LocalDateTime.now().plusMonths(1))
                .subscriptionStatus("ACTIVE")
                .build();
        when(tenantRepository.findById(tenantId)).thenReturn(Optional.of(tenant));

        boolean proceed = interceptor.preHandle(request, response, null);

        assertThat(proceed).isTrue();
        assertThat(response.getStatus()).isEqualTo(200);
    }

    // ── 5. Tenant with null subscriptionStatus and future expiry is not blocked

    @Test
    void tenant_nullSubscriptionStatus_futureExpiry_isNotBlocked() throws Exception {
        // Existing tenants before this feature have null subscriptionStatus — should not be blocked
        Tenant tenant = Tenant.builder()
                .id(tenantId).plan("STARTER")
                .planExpiresAt(LocalDateTime.now().plusMonths(1))
                .subscriptionStatus(null)
                .build();
        when(tenantRepository.findById(tenantId)).thenReturn(Optional.of(tenant));

        boolean proceed = interceptor.preHandle(request, response, null);

        assertThat(proceed).isTrue();
    }

    // ── 6. SUPERADMIN (null tenantId) is never blocked ───────────────────────

    @Test
    void superAdmin_nullTenantId_isNotBlocked() throws Exception {
        TenantContext.clear();  // SUPERADMIN has no tenant context

        boolean proceed = interceptor.preHandle(request, response, null);

        assertThat(proceed).isTrue();
        verify(tenantRepository, never()).findById(any());
    }

    // ── 7. Manually-suspended tenant (status=INACTIVE) is not subscription-blocked

    @Test
    void manuallySuspendedTenant_notSubscriptionBlocked() throws Exception {
        // A tenant with status=INACTIVE is an admin-suspended tenant.
        // The interceptor must NOT block it based on subscriptionStatus — only the
        // existing status field is relevant for manual suspension (handled elsewhere).
        // subscriptionStatus=ACTIVE means subscription is fine; status=INACTIVE is separate.
        Tenant tenant = Tenant.builder()
                .id(tenantId).plan("STARTER")
                .status("INACTIVE")  // manually suspended
                .planExpiresAt(LocalDateTime.now().plusMonths(1))
                .subscriptionStatus("ACTIVE")
                .build();
        when(tenantRepository.findById(tenantId)).thenReturn(Optional.of(tenant));

        boolean proceed = interceptor.preHandle(request, response, null);

        // Subscription logic allows it — 401/403 from SecurityConfig handles INACTIVE separately
        assertThat(proceed).isTrue();
    }

    // ── 8. Expired tenant response body has correct JSON error code ──────────

    @Test
    void expiredTenant_responseBody_containsErrorCode() throws Exception {
        Tenant tenant = Tenant.builder()
                .id(tenantId).plan("STARTER")
                .planExpiresAt(LocalDateTime.now().minusDays(5))
                .subscriptionStatus("PLAN_EXPIRED")
                .build();
        when(tenantRepository.findById(tenantId)).thenReturn(Optional.of(tenant));

        interceptor.preHandle(request, response, null);

        String body = response.getContentAsString();
        assertThat(body).contains("\"error\":\"PLAN_EXPIRED\"");
        assertThat(body).contains("\"message\":");
        assertThat(response.getContentType()).contains("application/json");
    }
}