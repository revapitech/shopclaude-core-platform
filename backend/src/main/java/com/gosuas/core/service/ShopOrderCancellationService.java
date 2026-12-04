package com.gosuas.core.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.gosuas.core.entity.Product;
import com.gosuas.core.entity.ShopOrder;
import com.gosuas.core.entity.ShopOrderItem;
import com.gosuas.core.entity.Tenant;
import com.gosuas.core.repository.ProductRepository;
import com.gosuas.core.repository.ShopOrderRepository;
import com.gosuas.core.repository.TenantRepository;
import com.razorpay.RazorpayClient;
import com.razorpay.Refund;
import jakarta.transaction.Transactional;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.json.JSONObject;
import org.springframework.stereotype.Service;

import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/**
 * Order cancellation — mirrors the shape of SalesReturnService (pessimistic-locked status
 * change, idempotent stock-restore flag, tenant-scoped validation) but for cancelling a
 * ShopOrder before it ships, instead of returning goods after delivery.
 *
 * Shared by both the customer-facing cancel endpoint (CustomerController) and the admin
 * cancel endpoint (AdminDataController) — same eligibility rules, same stock/refund handling,
 * only the actor role/id differs. Keeping this logic in one place is what satisfies
 * "customer and admin cancellation use the same backend business rules."
 */
@Service
@RequiredArgsConstructor
@Slf4j
public class ShopOrderCancellationService {

    private final ShopOrderRepository shopOrderRepository;
    private final ProductRepository productRepository;
    private final TenantRepository tenantRepository;
    private final OrderNotificationService orderNotificationService;

    private static final Set<String> CANCELLABLE_BASE_STATUSES = Set.of("PENDING", "CONFIRMED");

    /**
     * Pure eligibility check, reused both to compute the "cancellable" flag shown to the
     * frontend (so the UI never has to re-implement this rule) and inside cancelOrder itself.
     */
    public boolean isCancellable(ShopOrder order, Tenant tenant) {
        String status = order.getStatus();
        if (!CANCELLABLE_BASE_STATUSES.contains(status)) return false;
        if ("CONFIRMED".equals(status)) {
            // Null means "not yet configured" — treated as allowed (see Tenant.allowConfirmedOrderCancellation).
            Boolean allowConfirmed = tenant.getAllowConfirmedOrderCancellation();
            return allowConfirmed == null || allowConfirmed;
        }
        return true; // PENDING
    }

    @Transactional
    public ShopOrder cancelOrder(UUID orderId, UUID tenantId, String reason, String remarks,
                                  String actorRole, UUID actorUserId) {
        ShopOrder order = shopOrderRepository.findByIdForUpdate(orderId)
                .filter(o -> tenantId.equals(o.getTenantId()))
                .orElseThrow(() -> new IllegalArgumentException("Order not found: " + orderId));

        Tenant tenant = tenantRepository.findById(tenantId)
                .orElseThrow(() -> new IllegalArgumentException("Tenant not found: " + tenantId));

        if (!isCancellable(order, tenant)) {
            throw new IllegalArgumentException(
                    "Order " + order.getOrderNo() + " cannot be cancelled — current status is " + order.getStatus());
        }
        if (reason == null || reason.isBlank()) {
            throw new IllegalArgumentException("A cancellation reason is required.");
        }

        // Restore stock — guarded by stockRestored so a retried/duplicate call is a no-op.
        if (!order.isStockRestored()) {
            restoreStock(order, tenantId);
            order.setStockRestored(true);
        }

        // Refund — only when the order was actually paid online. Nothing to refund otherwise
        // (this is the COD-equivalent branch; there is no COD order flow in this storefront
        // yet, but the check is written against the data, not a payment-method field, so it
        // stays correct if one is ever added).
        if ("PAID".equals(order.getPaymentStatus()) && order.getRazorpayPaymentId() != null
                && order.getRefundStatus() == null) {
            initiateRefund(order, tenant);
        }

        order.setStatus("CANCELLED");
        order.setCancellationReason(reason.trim());
        order.setCancellationRemarks(remarks != null ? remarks.trim() : null);
        order.setCancelledByRole(actorRole);
        order.setCancelledByUserId(actorUserId);
        order.setCancelledAt(LocalDateTime.now());

        ShopOrder saved = shopOrderRepository.save(order);

        // Notify the vendor only for customer-initiated cancellations — an admin who cancels
        // an order already sees it happen live in their own UI, so notifying them of their
        // own action would just be noise. Runs inside this same transaction so the
        // notification commits/rolls back atomically with the cancellation itself.
        if ("CUSTOMER".equals(actorRole)) {
            orderNotificationService.notifyOrderCancelled(saved);
        }

        return saved;
    }

    /**
     * Re-fetches the live refund status from Razorpay and updates refundStatus accordingly.
     * This is the ONLY method that may ever write "COMPLETED" — a refund is never marked
     * complete just because the initiating API call succeeded (that only means it was
     * accepted for processing).
     */
    @Transactional
    public ShopOrder syncRefundStatus(UUID orderId, UUID tenantId) {
        ShopOrder order = shopOrderRepository.findByIdForUpdate(orderId)
                .filter(o -> tenantId.equals(o.getTenantId()))
                .orElseThrow(() -> new IllegalArgumentException("Order not found: " + orderId));

        if (order.getRefundReferenceId() == null) {
            throw new IllegalArgumentException("No refund has been initiated for this order.");
        }

        Tenant tenant = tenantRepository.findById(tenantId)
                .orElseThrow(() -> new IllegalArgumentException("Tenant not found: " + tenantId));

        try {
            RazorpayClient client = new RazorpayClient(tenant.getActiveKeyId(), tenant.getActiveKeySecret());
            Refund refund = client.payments.fetchRefund(order.getRazorpayPaymentId(), order.getRefundReferenceId());
            String rpStatus = refund.get("status");
            if ("processed".equalsIgnoreCase(rpStatus)) {
                order.setRefundStatus("COMPLETED");
            } else if ("failed".equalsIgnoreCase(rpStatus)) {
                order.setRefundStatus("FAILED");
            }
            // anything else (e.g. "pending") — leave as PROCESSING, still not confirmed.
        } catch (Exception e) {
            log.error("Failed to sync refund status for order {}: {}", order.getOrderNo(), e.getMessage(), e);
            throw new RuntimeException("Could not check refund status: " + e.getMessage());
        }

        return shopOrderRepository.save(order);
    }

    // ── Internal helpers ─────────────────────────────────────────────────────

    private void restoreStock(ShopOrder order, UUID tenantId) {
        ObjectMapper mapper = new ObjectMapper();
        for (ShopOrderItem item : order.getItems()) {
            if (item.getOfferId() != null) {
                // Combo item — comboContents is a JSON array of {barcode, productName, qty},
                // "qty" being the per-bundle component quantity; item.getQuantity() is the
                // number of bundles ordered. Mirrors the decrement loop in
                // PublicShopController.placeOrder, in reverse.
                if (item.getComboContents() == null) continue;
                try {
                    List<Map<String, Object>> contents = mapper.readValue(
                            item.getComboContents(), new com.fasterxml.jackson.core.type.TypeReference<List<Map<String, Object>>>() {});
                    for (Map<String, Object> row : contents) {
                        String barcode = (String) row.get("barcode");
                        int perBundleQty = ((Number) row.get("qty")).intValue();
                        int totalQty = perBundleQty * item.getQuantity();
                        productRepository.findByBarcodeAndTenantId(barcode, tenantId).ifPresent(p -> {
                            if (!Boolean.FALSE.equals(p.getTrackStock())) {
                                productRepository.restoreStock(p.getId(), tenantId, totalQty);
                            }
                        });
                    }
                } catch (Exception e) {
                    log.error("Failed to parse comboContents for order {} item {}: {}",
                            order.getOrderNo(), item.getId(), e.getMessage());
                }
            } else if (item.getProductId() != null) {
                Product product = productRepository.findById(item.getProductId()).orElse(null);
                // Only restore if the product is still tracked for stock — mirrors the same
                // condition placeOrder used to decide whether to decrement in the first place.
                // (If the product was deleted since the sale, there's nothing to restore to.)
                if (product != null && !Boolean.FALSE.equals(product.getTrackStock())) {
                    productRepository.restoreStock(item.getProductId(), tenantId, item.getQuantity());
                }
            }
        }
    }

    private void initiateRefund(ShopOrder order, Tenant tenant) {
        try {
            RazorpayClient client = new RazorpayClient(tenant.getActiveKeyId(), tenant.getActiveKeySecret());
            int amountPaise = order.getTotalAmount()
                    .multiply(BigDecimal.valueOf(100))
                    .intValue();

            JSONObject options = new JSONObject();
            options.put("amount", amountPaise);
            options.put("speed", "normal");

            Refund refund = client.payments.refund(order.getRazorpayPaymentId(), options);

            order.setRefundStatus("PROCESSING");
            order.setRefundAmount(order.getTotalAmount());
            order.setRefundReferenceId(refund.get("id").toString());
        } catch (Exception e) {
            // Refund failure must never block the cancellation itself — the order is still
            // cancelled and stock still restored; the refund is left for the admin to retry
            // via the "Check Refund Status" / future manual-retry path.
            log.error("Refund failed for order {}: {}", order.getOrderNo(), e.getMessage(), e);
            order.setRefundStatus("FAILED");
            order.setRefundAmount(order.getTotalAmount());
        }
    }
}
