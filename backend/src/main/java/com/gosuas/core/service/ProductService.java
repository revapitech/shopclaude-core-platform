package com.gosuas.core.service;

import com.gosuas.core.config.TenantContext;
import com.gosuas.core.dto.ProductRequest;
import com.gosuas.core.entity.Product;
import com.gosuas.core.entity.Tenant;
import com.gosuas.core.repository.BillItemRepository;
import com.gosuas.core.repository.ProductRepository;
import com.gosuas.core.repository.ShopOrderItemRepository;
import com.gosuas.core.repository.TenantRepository;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Service;
import java.util.List;
import java.util.UUID;

@Service
@RequiredArgsConstructor
public class ProductService {
    private final ProductRepository productRepository;
    private final TenantRepository tenantRepository;
    private final BillItemRepository billItemRepository;
    private final ShopOrderItemRepository shopOrderItemRepository;

    // Pasted spreadsheet values commonly carry a leading/trailing tab or space, which then
    // breaks exact SKU/barcode lookups (e.g. "\tHYD-MOU-002-BLA" never matches "HYD-MOU-002").
    private static String trim(String s) {
        return s == null ? null : s.strip();
    }

    private static int maxPhotosForPlan(String plan) {
        return "PRO".equals(plan) ? 6 : 2; // STARTER (₹999) → 2, PRO (₹1,699) → 6
    }

    // A colour variant gets its own single dedicated photo on top of the plan's general photo
    // quota — e.g. STARTER = up to 2 general photos + 1 for this colour, not instead of it.
    private static boolean hasColourVariant(String variantAttrsJson) {
        if (variantAttrsJson == null) return false;
        String lower = variantAttrsJson.toLowerCase();
        return lower.contains("\"colour\"") || lower.contains("\"color\"");
    }

    private static void validatePhotoLimit(String imageUrl, String plan, String variantAttrsJson) {
        int count = (imageUrl == null || imageUrl.isBlank()) ? 0 : imageUrl.split(",").length;
        int max = maxPhotosForPlan(plan) + (hasColourVariant(variantAttrsJson) ? 1 : 0);
        if (count > max) {
            throw new IllegalArgumentException(
                "Your plan allows up to " + maxPhotosForPlan(plan) + " product photos"
                + (hasColourVariant(variantAttrsJson) ? " plus 1 per colour variant" : "")
                + ". Upgrade to PRO for up to 6.");
        }
    }

    public Product create(ProductRequest request) {
        UUID tenantId = TenantContext.getTenantId();
        Tenant tenant = tenantRepository.findById(tenantId).orElse(null);

        // Enforce FREE plan product limit (50 products max)
        if (tenant != null && "FREE".equals(tenant.getPlan()) && productRepository.countByTenantId(tenantId) >= 50) {
            throw new IllegalArgumentException(
                "Free plan limit reached (50 products). Upgrade to Starter or Pro to add more.");
        }
        validatePhotoLimit(request.imageUrl(), tenant != null ? tenant.getPlan() : null, request.variantAttrs());

        String sku = trim(request.sku());
        if (sku == null || sku.isBlank()) {
            throw new IllegalArgumentException("SKU is required");
        }
        if (productRepository.findBySkuAndTenantId(sku, tenantId).isPresent()) {
            throw new IllegalArgumentException("SKU '" + sku + "' already exists");
        }
        if (request.stockQty() != null && request.stockQty() < 0) {
            throw new IllegalArgumentException("Stock quantity cannot be negative");
        }
        String barcode = generateEan13();
        String productType = request.productType() != null ? request.productType() : "OTHER";
        boolean isRental = "RENTAL".equalsIgnoreCase(productType);
        Product product = Product.builder()
                .tenantId(tenantId)
                .name(trim(request.name()))
                .category(trim(request.category()))
                .color(trim(request.color()))
                .size(trim(request.size()))
                .sku(sku)
                .barcode(barcode)
                .purchasePrice(request.purchasePrice())
                .sellingPrice(request.sellingPrice())
                .mrp(request.mrp())
                .productType(productType)
                .depositAmount(request.depositAmount())
                .rentAmount(request.rentAmount())
                .stockQty(request.stockQty())
                .lowStockAlertQty(request.lowStockAlertQty())
                .imageUrl(request.imageUrl())
                .colorPhotoUrl(request.colorPhotoUrl())
                .description(trim(request.description()))
                .subcategory(trim(request.subcategory()))
                .variantAttrs(request.variantAttrs())
                .hsnCode(trim(request.hsnCode()))
                .gstRate(request.gstRate())
                .active(request.active() != null ? request.active() : Boolean.FALSE)
                .festiveOffer(request.festiveOffer() != null ? request.festiveOffer() : Boolean.FALSE)
                // Choosing "Rental" as the product type always makes it rental-eligible,
                // independent of the separate legacy rentalAvailable flag some tenants still use.
                .rentalAvailable(isRental ? Boolean.TRUE : (request.rentalAvailable() != null ? request.rentalAvailable() : Boolean.FALSE))
                .trackStock(request.trackStock() != null ? request.trackStock() : Boolean.TRUE)
                .variantImages(request.variantImages())
                .familyId(request.familyId())
                .build();
        return productRepository.save(product);
    }

    public List<Product> list() {
        return productRepository.findAllByTenantId(TenantContext.getTenantId());
    }

    public Product findByBarcode(String barcode) {
        return productRepository.findByBarcodeAndTenantId(barcode, TenantContext.getTenantId())
                .orElseThrow(() -> new RuntimeException("Product not found for barcode: " + barcode));
    }

    public java.util.Optional<Product> findByBarcodeOpt(String barcode) {
        return productRepository.findByBarcodeAndTenantId(barcode, TenantContext.getTenantId());
    }

    public java.util.Optional<Product> findBySkuOpt(String sku) {
        return productRepository.findBySkuAndTenantId(sku, TenantContext.getTenantId());
    }

    /**
     * Unified Offline Billing lookup: resolves a scanned/typed code as, in order,
     * an exact barcode, an exact (variant) SKU, or a base SKU shared by multiple
     * colour/size variants ("RB4" resolving "RB4-BLU"/"RB4-BLK"). Never guesses a
     * variant on the caller's behalf: an AMBIGUOUS result is returned whenever more
     * than one row could satisfy the typed/scanned code.
     *
     * A scanned BARCODE always resolves directly, even if the product has colour
     * siblings — it is physically tied to one specific unit, so there is nothing
     * to disambiguate.
     *
     * A typed SKU is different: one colour variant's own SKU is sometimes the bare
     * base SKU itself (e.g. "UTC-HD-103" = Black, with siblings "UTC-HD-103-GRE" /
     * "UTC-HD-103-SIL"). Typing that SKU must still show the picker rather than
     * silently landing on Black just because it happened to be an exact match —
     * so an exact SKU match is also checked for siblings before resolving directly.
     */
    public java.util.Optional<com.gosuas.core.dto.ProductLookupResponse> lookup(String rawCode) {
        String code = rawCode == null ? "" : rawCode.strip();
        if (code.isBlank()) return java.util.Optional.empty();
        UUID tenantId = TenantContext.getTenantId();

        java.util.Optional<Product> byBarcode = productRepository.findByBarcodeAndTenantId(code, tenantId);
        if (byBarcode.isPresent()) {
            return java.util.Optional.of(com.gosuas.core.dto.ProductLookupResponse.exact(byBarcode.get()));
        }

        java.util.Optional<Product> bySku = productRepository.findBySkuAndTenantId(code, tenantId);
        if (bySku.isPresent()) {
            Product matched = bySku.get();
            List<Product> siblings = productRepository.findByTenantIdAndSkuStartingWith(tenantId, matched.getSku() + "-");
            if (siblings.isEmpty()) {
                return java.util.Optional.of(com.gosuas.core.dto.ProductLookupResponse.exact(matched));
            }
            List<Product> family = new java.util.ArrayList<>(siblings);
            family.add(matched);
            return java.util.Optional.of(com.gosuas.core.dto.ProductLookupResponse.ambiguous(sortByColor(family)));
        }

        List<Product> siblings = productRepository.findByTenantIdAndSkuStartingWith(tenantId, code + "-");
        if (siblings.size() == 1) {
            return java.util.Optional.of(com.gosuas.core.dto.ProductLookupResponse.exact(siblings.get(0)));
        }
        if (siblings.size() > 1) {
            return java.util.Optional.of(com.gosuas.core.dto.ProductLookupResponse.ambiguous(sortByColor(siblings)));
        }
        return java.util.Optional.empty();
    }

    private static List<Product> sortByColor(List<Product> products) {
        return products.stream()
                .sorted(java.util.Comparator.comparing(p -> p.getColor() == null ? "" : p.getColor()))
                .toList();
    }

    private String generateEan13() {
        String base = String.format("%012d", Math.abs(System.nanoTime()) % 1_000_000_000_000L);
        int sum = 0;
        for (int i = 0; i < 12; i++) {
            int d = base.charAt(i) - '0';
            sum += (i % 2 == 0) ? d : d * 3;
        }
        int check = (10 - (sum % 10)) % 10;
        return base + check;
    }

    /**
     * Deletes a product/variant — unless it already appears in a historical bill or order,
     * in which case it is deactivated instead. Hard-deleting a sold variant would either break
     * the BillItem->Product foreign key or silently orphan the order's record of what was sold;
     * historical invoices/orders must stay intact and reproducible.
     */
    /** @return true if the product was deactivated instead of deleted (it has order history) */
    public boolean delete(UUID productId) {
        UUID tenantId = TenantContext.getTenantId();
        Product product = productRepository.findById(productId)
                .filter(p -> tenantId.equals(p.getTenantId()))
                .orElseThrow(() -> new RuntimeException("Product not found"));
        boolean hasHistory = billItemRepository.existsByProduct_Id(productId)
                || shopOrderItemRepository.existsByProductId(productId);
        if (hasHistory) {
            product.setActive(false);
            productRepository.save(product);
        } else {
            productRepository.delete(product);
        }
        return hasHistory;
    }

    public Product updateStock(UUID productId, Integer qty) {
        UUID tenantId = TenantContext.getTenantId();
        Product product = productRepository.findById(productId)
                .filter(p -> tenantId.equals(p.getTenantId()))
                .orElseThrow(() -> new RuntimeException("Product not found"));
        product.setStockQty(qty);
        return productRepository.save(product);
    }

    public Product update(UUID productId, ProductRequest request) {
        UUID tenantId = TenantContext.getTenantId();
        if (request.stockQty() != null && request.stockQty() < 0) {
            throw new IllegalArgumentException("Stock quantity cannot be negative");
        }
        Product product = productRepository.findById(productId)
                .filter(p -> tenantId.equals(p.getTenantId()))
                .orElseThrow(() -> new RuntimeException("Product not found"));
        if (request.imageUrl() != null) {
            int newCount = request.imageUrl().isBlank() ? 0 : request.imageUrl().split(",").length;
            int oldCount = (product.getImageUrl() == null || product.getImageUrl().isBlank())
                    ? 0 : product.getImageUrl().split(",").length;
            // Only enforce the plan limit when adding photos, so downgraded tenants can still
            // edit other fields without being forced to delete photos they already had.
            if (newCount > oldCount) {
                Tenant tenant = tenantRepository.findById(tenantId).orElse(null);
                validatePhotoLimit(request.imageUrl(), tenant != null ? tenant.getPlan() : null, request.variantAttrs());
            }
        }
        product.setName(trim(request.name()));
        if (request.category() != null) product.setCategory(trim(request.category()));
        if (request.sku() != null) product.setSku(trim(request.sku()));
        if (request.barcode() != null && !request.barcode().isBlank() && !request.barcode().equals(product.getBarcode())) {
            // Uniqueness check is tenant-scoped: a barcode used by another tenant is not a conflict.
            productRepository.findByBarcodeAndTenantId(request.barcode(), tenantId).ifPresent(existing -> {
                if (!existing.getId().equals(productId)) {
                    throw new IllegalArgumentException("Barcode '" + request.barcode() + "' is already in use.");
                }
            });
            product.setBarcode(request.barcode());
        }
        product.setColor(trim(request.color()));
        product.setSize(trim(request.size()));
        product.setPurchasePrice(request.purchasePrice());
        product.setSellingPrice(request.sellingPrice());
        product.setMrp(request.mrp());
        product.setDepositAmount(request.depositAmount());
        product.setRentAmount(request.rentAmount());
        product.setStockQty(request.stockQty());
        product.setVariantAttrs(request.variantAttrs());
        if (request.imageUrl() != null) product.setImageUrl(request.imageUrl());
        product.setColorPhotoUrl(request.colorPhotoUrl());
        if (request.description() != null) product.setDescription(trim(request.description()));
        if (request.featured() != null) product.setFeatured(request.featured());
        if (request.festiveOffer() != null) product.setFestiveOffer(request.festiveOffer());
        if (request.subcategory() != null) product.setSubcategory(trim(request.subcategory()));
        if (request.active() != null) product.setActive(request.active());
        if (request.hsnCode() != null) product.setHsnCode(trim(request.hsnCode()));
        // Allow explicitly setting gstRate to null (to remove GST from a product)
        product.setGstRate(request.gstRate());
        if (request.productType() != null) product.setProductType(request.productType());
        boolean isRental = "RENTAL".equalsIgnoreCase(product.getProductType());
        if (isRental) product.setRentalAvailable(true);
        else if (request.rentalAvailable() != null) product.setRentalAvailable(request.rentalAvailable());
        if (request.trackStock() != null) product.setTrackStock(request.trackStock());
        // variantImages is always set (null to clear, string to update); nullable is intentional
        product.setVariantImages(request.variantImages());
        product.setDiscountEnabled(Boolean.TRUE.equals(request.discountEnabled()));
        product.setDiscountType(request.discountType());
        product.setDiscountValue(request.discountValue());
        product.setDiscountStart(request.discountStart());
        product.setDiscountEnd(request.discountEnd());
        // Always set (not guarded by != null): the frontend sends the full intended value
        // every time — the shared id to keep, a freshly generated one, or null when the
        // product no longer has any variant groups — same convention as color/size above.
        product.setFamilyId(request.familyId());
        return productRepository.save(product);
    }
}
