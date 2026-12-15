package com.gosuas.core.controller;

import com.gosuas.core.dto.PublicProductDTO;
import com.gosuas.core.entity.ShopOrder;
import com.gosuas.core.entity.ShopOrderItem;
import com.gosuas.core.entity.StorefrontCustomer;
import com.gosuas.core.entity.Tenant;
import com.gosuas.core.entity.WishlistItem;
import com.gosuas.core.repository.ProductRepository;
import com.gosuas.core.repository.ShopOrderRepository;
import com.gosuas.core.repository.StorefrontCustomerRepository;
import com.gosuas.core.repository.TenantRepository;
import com.gosuas.core.repository.WishlistItemRepository;
import com.gosuas.core.service.ShopOrderCancellationService;
import jakarta.transaction.Transactional;
import lombok.RequiredArgsConstructor;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * Protected endpoints for authenticated storefront customers (role = CUSTOMER).
 * The JWT must be obtained via /api/public/customer-auth/verify-otp.
 */
@RestController
@RequestMapping("/api/customer")
@RequiredArgsConstructor
public class CustomerController {

    private final StorefrontCustomerRepository customerRepository;
    private final WishlistItemRepository wishlistItemRepository;
    private final ProductRepository productRepository;
    private final ShopOrderRepository shopOrderRepository;
    private final TenantRepository tenantRepository;
    private final ShopOrderCancellationService cancellationService;

    // ── Profile ──────────────────────────────────────────────────────────────

    @GetMapping("/profile")
    public ResponseEntity<Map<String, Object>> getProfile(Authentication auth) {
        UUID customerId = UUID.fromString(auth.getName());
        StorefrontCustomer customer = customerRepository.findById(customerId)
                .orElseThrow(() -> new IllegalArgumentException("Customer not found."));
        return ResponseEntity.ok(Map.of(
                "id", customer.getId().toString(),
                "phone", customer.getPhone(),
                "name", customer.getName() != null ? customer.getName() : "",
                "createdAt", customer.getCreatedAt() != null ? customer.getCreatedAt().toString() : ""
        ));
    }

    @PatchMapping("/profile/name")
    public ResponseEntity<Map<String, Object>> updateName(
            Authentication auth, @RequestBody Map<String, String> body) {
        UUID customerId = UUID.fromString(auth.getName());
        String name = body.getOrDefault("name", "").trim();
        if (name.isEmpty()) {
            return ResponseEntity.badRequest().body(Map.of("error", "Name cannot be empty."));
        }
        StorefrontCustomer customer = customerRepository.findById(customerId)
                .orElseThrow(() -> new IllegalArgumentException("Customer not found."));
        customer.setName(name);
        customerRepository.save(customer);
        return ResponseEntity.ok(Map.of("name", name));
    }

    // ── Wishlist ──────────────────────────────────────────────────────────────

    /**
     * Returns the full list of wishlist products (as PublicProductDTO) for the customer.
     * Products that have been deleted or deactivated are silently excluded.
     */
    @GetMapping("/wishlist")
    public ResponseEntity<List<PublicProductDTO>> getWishlist(Authentication auth) {
        UUID customerId = UUID.fromString(auth.getName());
        List<WishlistItem> items = wishlistItemRepository.findAllByCustomerId(customerId);
        List<PublicProductDTO> products = items.stream()
                .flatMap(item -> productRepository.findById(item.getProductId()).stream())
                .filter(p -> Boolean.TRUE.equals(p.getActive()))
                .map(PublicProductDTO::new)
                .toList();
        return ResponseEntity.ok(products);
    }

    /**
     * Returns a plain list of product UUIDs the customer has wishlisted.
     * Used by the frontend to know which hearts to highlight on page load.
     */
    @GetMapping("/wishlist/ids")
    public ResponseEntity<List<String>> getWishlistIds(Authentication auth) {
        UUID customerId = UUID.fromString(auth.getName());
        List<String> ids = wishlistItemRepository.findAllByCustomerId(customerId)
                .stream()
                .map(item -> item.getProductId().toString())
                .toList();
        return ResponseEntity.ok(ids);
    }

    /**
     * POST /api/customer/wishlist
     * Body: { "productId": "uuid" }
     * Adds a product to the wishlist. Duplicate adds are silently ignored (idempotent).
     */
    @PostMapping("/wishlist")
    @Transactional
    public ResponseEntity<Map<String, String>> addToWishlist(
            Authentication auth, @RequestBody Map<String, String> body) {
        UUID customerId = UUID.fromString(auth.getName());

        String productIdStr = body.getOrDefault("productId", "");
        if (productIdStr.isBlank()) {
            return ResponseEntity.badRequest().body(Map.of("error", "productId is required."));
        }
        UUID productId = UUID.fromString(productIdStr);

        // Validate product exists and belongs to this tenant
        StorefrontCustomer customer = customerRepository.findById(customerId)
                .orElseThrow(() -> new IllegalArgumentException("Customer not found."));

        boolean productExists = productRepository.findById(productId)
                .map(p -> p.getTenantId().equals(customer.getTenantId()))
                .orElse(false);
        if (!productExists) {
            return ResponseEntity.status(HttpStatus.NOT_FOUND).body(Map.of("error", "Product not found."));
        }

        // Idempotent: skip if already in wishlist
        if (!wishlistItemRepository.existsByCustomerIdAndProductId(customerId, productId)) {
            wishlistItemRepository.save(WishlistItem.builder()
                    .customerId(customerId)
                    .tenantId(customer.getTenantId())
                    .productId(productId)
                    .build());
        }

        return ResponseEntity.ok(Map.of("message", "Added to wishlist."));
    }

    /**
     * DELETE /api/customer/wishlist/{productId}
     * Removes a product from the wishlist. Idempotent.
     */
    @DeleteMapping("/wishlist/{productId}")
    @Transactional
    public ResponseEntity<Void> removeFromWishlist(
            Authentication auth, @PathVariable UUID productId) {
        UUID customerId = UUID.fromString(auth.getName());
        wishlistItemRepository.deleteByCustomerIdAndProductId(customerId, productId);
        return ResponseEntity.noContent().build();
    }

    // ── My Orders ────────────────────────────────────────────────────────────

    @GetMapping("/orders")
    public ResponseEntity<List<Map<String, Object>>> getMyOrders(Authentication auth) {
        UUID customerId = UUID.fromString(auth.getName());
        StorefrontCustomer customer = customerRepository.findById(customerId)
                .orElseThrow(() -> new IllegalArgumentException("Customer not found."));
        Tenant tenant = tenantRepository.findById(customer.getTenantId())
                .orElseThrow(() -> new IllegalArgumentException("Shop not found."));

        List<ShopOrder> orders = shopOrderRepository.findForCustomer(
                customer.getTenantId(), customerId, customer.getPhone());

        List<Map<String, Object>> response = orders.stream()
                .map(o -> toOrderMap(o, tenant))
                .toList();
        return ResponseEntity.ok(response);
    }

    /**
     * POST /api/customer/orders/{id}/cancel
     * Body: { "reason": "CHANGE_OF_MIND", "remarks": "optional free text" }
     */
    @PostMapping("/orders/{id}/cancel")
    public ResponseEntity<?> cancelMyOrder(
            Authentication auth, @PathVariable UUID id, @RequestBody Map<String, String> body) {
        UUID customerId = UUID.fromString(auth.getName());
        StorefrontCustomer customer = customerRepository.findById(customerId)
                .orElseThrow(() -> new IllegalArgumentException("Customer not found."));

        ShopOrder order = shopOrderRepository.findById(id)
                .filter(o -> customer.getTenantId().equals(o.getTenantId()))
                .orElseThrow(() -> new IllegalArgumentException("Order not found."));

        // Ownership: linked by customerId, or (for orders placed before/without login) by
        // matching the AUTHENTICATED customer's own phone — never a client-supplied value,
        // so one customer can never cancel another's order.
        boolean owns = customerId.equals(order.getCustomerId())
                || (order.getCustomerId() == null && customer.getPhone().equals(order.getCustomerPhone()));
        if (!owns) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN)
                    .body(Map.of("error", "You do not have permission to cancel this order."));
        }

        try {
            ShopOrder cancelled = cancellationService.cancelOrder(
                    id, customer.getTenantId(), body.get("reason"), body.get("remarks"),
                    "CUSTOMER", customerId);
            Tenant tenant = tenantRepository.findById(customer.getTenantId()).orElseThrow();
            return ResponseEntity.ok(toOrderMap(cancelled, tenant));
        } catch (IllegalArgumentException e) {
            return ResponseEntity.badRequest().body(Map.of("error", e.getMessage()));
        }
    }

    private Map<String, Object> toOrderMap(ShopOrder o, Tenant tenant) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", o.getId().toString());
        m.put("orderNo", o.getOrderNo());
        m.put("status", o.getStatus());
        m.put("createdAt", o.getCreatedAt() != null ? o.getCreatedAt().toString() : "");
        m.put("totalAmount", o.getTotalAmount());
        m.put("houseNo", o.getHouseNo());
        m.put("street", o.getStreet());
        m.put("city", o.getCity());
        m.put("pincode", o.getPincode());
        m.put("state", o.getState());
        m.put("country", o.getCountry());
        m.put("cancellable", cancellationService.isCancellable(o, tenant));
        m.put("cancellationReason", o.getCancellationReason());
        m.put("cancellationRemarks", o.getCancellationRemarks());
        m.put("cancelledAt", o.getCancelledAt() != null ? o.getCancelledAt().toString() : null);
        m.put("refundStatus", o.getRefundStatus());
        m.put("refundAmount", o.getRefundAmount());
        List<Map<String, Object>> items = o.getItems() != null
                ? o.getItems().stream().map(this::toItemMap).toList()
                : List.of();
        m.put("items", items);
        return m;
    }

    private Map<String, Object> toItemMap(ShopOrderItem i) {
        Map<String, Object> im = new LinkedHashMap<>();
        im.put("productName", i.getProductName());
        im.put("quantity", i.getQuantity());
        im.put("lineTotal", i.getLineTotal());
        im.put("selectedColor", i.getSelectedColor());
        im.put("selectedSize", i.getSelectedSize());
        // Named "variantAttrs" (not "selectedAttrsJson") so the frontend's variantLabel()
        // helper reads order items the same way it already reads Product rows.
        im.put("variantAttrs", i.getSelectedAttrsJson());
        return im;
    }
}