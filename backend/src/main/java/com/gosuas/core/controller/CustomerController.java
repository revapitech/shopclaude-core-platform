package com.gosuas.core.controller;

import com.gosuas.core.dto.PublicProductDTO;
import com.gosuas.core.entity.StorefrontCustomer;
import com.gosuas.core.entity.WishlistItem;
import com.gosuas.core.repository.ProductRepository;
import com.gosuas.core.repository.StorefrontCustomerRepository;
import com.gosuas.core.repository.WishlistItemRepository;
import jakarta.transaction.Transactional;
import lombok.RequiredArgsConstructor;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;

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
}