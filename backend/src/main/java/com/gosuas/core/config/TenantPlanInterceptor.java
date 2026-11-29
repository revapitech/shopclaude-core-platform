package com.gosuas.core.config;

import com.gosuas.core.entity.Tenant;
import com.gosuas.core.repository.TenantRepository;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Component;
import org.springframework.web.servlet.HandlerInterceptor;

import java.io.IOException;
import java.util.UUID;

/**
 * Blocks admin API access for tenants whose paid subscription has expired.
 *
 * Rules enforced here:
 *   - Only STARTER / PRO plans with a non-null planExpiresAt are ever blocked.
 *   - FREE tenants: never blocked.
 *   - Legacy paid tenants with null planExpiresAt (pre-billing-cycle era): never blocked.
 *   - Tenants with subscriptionStatus = PLAN_EXPIRED: blocked with 402.
 *   - SUPERADMIN requests (tenantId = null): never blocked.
 *
 * The `status` field (manual admin suspension) is intentionally NOT checked here.
 * Subscription expiry is tracked exclusively via `subscriptionStatus` to prevent
 * a manually-suspended tenant from being automatically reactivated or further blocked
 * by subscription logic.
 *
 * Path exclusions (configured in WebConfig.addInterceptors):
 *   /api/auth/**          — login/signup, already permitAll in SecurityConfig
 *   /api/public/**        — storefront, no auth required
 *   /api/payment/**       — Razorpay order creation, already permitAll
 *   /api/barcodes/**      — public barcode lookup, already permitAll
 *   /api/customer/**      — storefront customer auth, CUSTOMER role
 *   /api/tenant/info      — expired tenant MUST be able to view their plan state
 *   /api/tenant/upgrade-plan — expired tenant MUST be able to renew
 */
@Component
@RequiredArgsConstructor
public class TenantPlanInterceptor implements HandlerInterceptor {

    private final TenantRepository tenantRepository;

    @Override
    public boolean preHandle(HttpServletRequest request,
                             HttpServletResponse response,
                             Object handler) throws IOException {

        UUID tenantId = TenantContext.getTenantId();
        if (tenantId == null) {
            // SUPERADMIN or unauthenticated — no tenant context, skip
            return true;
        }

        Tenant tenant = tenantRepository.findById(tenantId).orElse(null);
        if (tenant == null) {
            // Tenant not found — let normal 404/401 handling take over
            return true;
        }

        // FREE tenants and legacy tenants with no expiry are never subscription-blocked
        if ("FREE".equals(tenant.getPlan()) || tenant.getPlanExpiresAt() == null) {
            return true;
        }

        if ("PLAN_EXPIRED".equals(tenant.getSubscriptionStatus())) {
            response.setStatus(402);
            response.setContentType("application/json");
            response.setCharacterEncoding("UTF-8");
            response.getWriter().write(
                "{\"error\":\"PLAN_EXPIRED\"," +
                "\"message\":\"Your subscription has expired. Please renew your plan to continue.\"}"
            );
            return false;
        }

        return true;
    }
}