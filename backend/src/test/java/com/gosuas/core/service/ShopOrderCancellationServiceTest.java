package com.gosuas.core.service;

import com.gosuas.core.entity.Product;
import com.gosuas.core.entity.ShopOrder;
import com.gosuas.core.entity.ShopOrderItem;
import com.gosuas.core.entity.Tenant;
import com.gosuas.core.repository.ProductRepository;
import com.gosuas.core.repository.ShopOrderRepository;
import com.gosuas.core.repository.TenantRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;

import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.Mockito.*;

/**
 * Mirrors the Mockito-mocked-repository style this project already uses in its tests
 * (plain JUnit 5 + Mockito via spring-boot-starter-test; no Testcontainers here).
 */
@ExtendWith(MockitoExtension.class)
class ShopOrderCancellationServiceTest {

    @Mock private ShopOrderRepository shopOrderRepository;
    @Mock private ProductRepository productRepository;
    @Mock private TenantRepository tenantRepository;
    @Mock private OrderNotificationService orderNotificationService;

    private ShopOrderCancellationService service;

    private static final UUID TENANT_ID = UUID.randomUUID();
    private static final UUID ORDER_ID = UUID.randomUUID();
    private static final UUID PRODUCT_ID = UUID.randomUUID();

    @BeforeEach
    void setUp() {
        service = new ShopOrderCancellationService(shopOrderRepository, productRepository, tenantRepository, orderNotificationService);
    }

    private Tenant tenant(Boolean allowConfirmed) {
        return Tenant.builder().id(TENANT_ID).allowConfirmedOrderCancellation(allowConfirmed).build();
    }

    private ShopOrder order(String status, boolean stockRestored) {
        ShopOrderItem item = ShopOrderItem.builder()
                .id(UUID.randomUUID())
                .productId(PRODUCT_ID)
                .productName("Test Product")
                .quantity(3)
                .unitPrice(BigDecimal.TEN)
                .lineTotal(BigDecimal.valueOf(30))
                .build();
        List<ShopOrderItem> items = new ArrayList<>();
        items.add(item);

        ShopOrder o = new ShopOrder();
        o.setId(ORDER_ID);
        o.setTenantId(TENANT_ID);
        o.setOrderNo("WEB-TEST-0001");
        o.setStatus(status);
        o.setTotalAmount(BigDecimal.valueOf(30));
        o.setPaymentStatus("PAID");
        o.setRazorpayPaymentId("pay_test123");
        o.setStockRestored(stockRestored);
        o.setItems(items);
        return o;
    }

    // ── isCancellable ────────────────────────────────────────────────────────

    @Test
    void pendingOrderIsCancellable() {
        assertThat(service.isCancellable(order("PENDING", false), tenant(true))).isTrue();
    }

    @Test
    void confirmedOrderIsCancellableWhenPolicyAllows() {
        assertThat(service.isCancellable(order("CONFIRMED", false), tenant(true))).isTrue();
    }

    @Test
    void confirmedOrderIsNotCancellableWhenPolicyDisallows() {
        assertThat(service.isCancellable(order("CONFIRMED", false), tenant(false))).isFalse();
    }

    @Test
    void confirmedOrderIsCancellableWhenPolicyIsNull_defaultsToAllowed() {
        assertThat(service.isCancellable(order("CONFIRMED", false), tenant(null))).isTrue();
    }

    @Test
    void shippedDeliveredAndCancelledOrdersAreNeverCancellable() {
        assertThat(service.isCancellable(order("SHIPPED", false), tenant(true))).isFalse();
        assertThat(service.isCancellable(order("DELIVERED", false), tenant(true))).isFalse();
        assertThat(service.isCancellable(order("CANCELLED", false), tenant(true))).isFalse();
    }

    // ── cancelOrder: eligibility rejection ──────────────────────────────────

    @Test
    void cancelOrder_rejectsAlreadyShippedOrder() {
        ShopOrder shipped = order("SHIPPED", false);
        when(shopOrderRepository.findByIdForUpdate(ORDER_ID)).thenReturn(Optional.of(shipped));
        when(tenantRepository.findById(TENANT_ID)).thenReturn(Optional.of(tenant(true)));

        assertThatThrownBy(() ->
                service.cancelOrder(ORDER_ID, TENANT_ID, "CHANGE_OF_MIND", null, "CUSTOMER", UUID.randomUUID()))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("cannot be cancelled");

        verify(productRepository, never()).restoreStock(any(), any(), anyInt());
    }

    @Test
    void cancelOrder_rejectsAlreadyCancelledOrder() {
        ShopOrder cancelled = order("CANCELLED", true);
        when(shopOrderRepository.findByIdForUpdate(ORDER_ID)).thenReturn(Optional.of(cancelled));
        when(tenantRepository.findById(TENANT_ID)).thenReturn(Optional.of(tenant(true)));

        assertThatThrownBy(() ->
                service.cancelOrder(ORDER_ID, TENANT_ID, "CHANGE_OF_MIND", null, "CUSTOMER", UUID.randomUUID()))
                .isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void cancelOrder_requiresAReason() {
        ShopOrder pending = order("PENDING", false);
        when(shopOrderRepository.findByIdForUpdate(ORDER_ID)).thenReturn(Optional.of(pending));
        when(tenantRepository.findById(TENANT_ID)).thenReturn(Optional.of(tenant(true)));

        assertThatThrownBy(() ->
                service.cancelOrder(ORDER_ID, TENANT_ID, "  ", null, "CUSTOMER", UUID.randomUUID()))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("reason");
    }

    // ── cancelOrder: stock restoration ──────────────────────────────────────

    @Test
    void cancelOrder_restoresStockForTrackedProduct() {
        ShopOrder pending = order("PENDING", false);
        Product tracked = Product.builder().id(PRODUCT_ID).tenantId(TENANT_ID).trackStock(true).build();

        when(shopOrderRepository.findByIdForUpdate(ORDER_ID)).thenReturn(Optional.of(pending));
        when(tenantRepository.findById(TENANT_ID)).thenReturn(Optional.of(tenant(true)));
        when(productRepository.findById(PRODUCT_ID)).thenReturn(Optional.of(tracked));
        when(shopOrderRepository.save(any(ShopOrder.class))).thenAnswer(inv -> inv.getArgument(0));

        ShopOrder result = service.cancelOrder(ORDER_ID, TENANT_ID, "CHANGE_OF_MIND", "no longer needed", "CUSTOMER", UUID.randomUUID());

        verify(productRepository, times(1)).restoreStock(PRODUCT_ID, TENANT_ID, 3);
        assertThat(result.getStatus()).isEqualTo("CANCELLED");
        assertThat(result.isStockRestored()).isTrue();
        assertThat(result.getCancellationReason()).isEqualTo("CHANGE_OF_MIND");
        assertThat(result.getCancelledByRole()).isEqualTo("CUSTOMER");
        assertThat(result.getCancelledAt()).isNotNull();
    }

    @Test
    void cancelOrder_skipsRestoreForUntrackedProduct() {
        ShopOrder pending = order("PENDING", false);
        Product untracked = Product.builder().id(PRODUCT_ID).tenantId(TENANT_ID).trackStock(false).build();

        when(shopOrderRepository.findByIdForUpdate(ORDER_ID)).thenReturn(Optional.of(pending));
        when(tenantRepository.findById(TENANT_ID)).thenReturn(Optional.of(tenant(true)));
        when(productRepository.findById(PRODUCT_ID)).thenReturn(Optional.of(untracked));
        when(shopOrderRepository.save(any(ShopOrder.class))).thenAnswer(inv -> inv.getArgument(0));

        service.cancelOrder(ORDER_ID, TENANT_ID, "OTHER", null, "CUSTOMER", UUID.randomUUID());

        verify(productRepository, never()).restoreStock(any(), any(), anyInt());
    }

    @Test
    void cancelOrder_doesNotDoubleRestoreStock_whenAlreadyRestored() {
        // Simulates a duplicate/retried cancel request arriving after the order is already
        // CONFIRMED->cancelled-in-progress with stockRestored already true (defensive check;
        // in practice isCancellable already blocks a CANCELLED order from reaching here, but
        // this guards the stock-restore step itself independently).
        ShopOrder pending = order("PENDING", true);

        when(shopOrderRepository.findByIdForUpdate(ORDER_ID)).thenReturn(Optional.of(pending));
        when(tenantRepository.findById(TENANT_ID)).thenReturn(Optional.of(tenant(true)));
        when(shopOrderRepository.save(any(ShopOrder.class))).thenAnswer(inv -> inv.getArgument(0));

        service.cancelOrder(ORDER_ID, TENANT_ID, "OTHER", null, "CUSTOMER", UUID.randomUUID());

        verify(productRepository, never()).restoreStock(any(), any(), anyInt());
    }

    // ── cancelOrder: refund branch ───────────────────────────────────────────

    @Test
    void cancelOrder_codShapedOrder_skipsRefundEntirely() {
        ShopOrder notPaid = order("PENDING", false);
        notPaid.setPaymentStatus(null);
        notPaid.setRazorpayPaymentId(null);
        Product tracked = Product.builder().id(PRODUCT_ID).tenantId(TENANT_ID).trackStock(true).build();

        when(shopOrderRepository.findByIdForUpdate(ORDER_ID)).thenReturn(Optional.of(notPaid));
        when(tenantRepository.findById(TENANT_ID)).thenReturn(Optional.of(tenant(true)));
        when(productRepository.findById(PRODUCT_ID)).thenReturn(Optional.of(tracked));
        when(shopOrderRepository.save(any(ShopOrder.class))).thenAnswer(inv -> inv.getArgument(0));

        ShopOrder result = service.cancelOrder(ORDER_ID, TENANT_ID, "OTHER", null, "ADMIN", UUID.randomUUID());

        assertThat(result.getRefundStatus()).isNull();
    }

    // Note: a true "refund succeeds against Razorpay" / "refund API throws" test would require
    // mocking the Razorpay SDK's RazorpayClient, which this service constructs internally via
    // `new RazorpayClient(...)` rather than receiving it injected. That's consistent with how
    // PublicPaymentController already does it elsewhere in this codebase, but it does mean the
    // refund network call itself isn't unit-testable without a wrapper/seam — exercised instead
    // via the manual verification steps in the plan (cancel a real prepaid test order against
    // a tenant's Razorpay test-mode account).
}
