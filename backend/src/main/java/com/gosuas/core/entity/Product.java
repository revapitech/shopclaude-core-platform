package com.gosuas.core.entity;

import jakarta.persistence.*;
import lombok.*;
import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.util.UUID;

@Entity
@Table(indexes = {
    @Index(name = "idx_product_tenant_id", columnList = "tenant_id"),
    @Index(name = "idx_product_family_id", columnList = "family_id")
})
@Getter @Setter @NoArgsConstructor @AllArgsConstructor @Builder
public class Product {
    @Id
    @GeneratedValue(strategy = GenerationType.UUID)
    private UUID id;

    @Column(name = "tenant_id")
    private UUID tenantId;

    @Column(nullable = false)
    private String name;

    private String category;
    private String color;
    private String size;

    @Column(unique = true, nullable = false)
    private String sku;

    @Column(unique = true, nullable = false)
    private String barcode;

    private BigDecimal purchasePrice;
    private BigDecimal sellingPrice;
    private BigDecimal mrp;

    // RENTAL products use these instead of sellingPrice/mrp — set by the Product Type toggle.
    @Column(name = "product_type")
    private String productType; // OTHER (default) or RENTAL
    private BigDecimal depositAmount;
    private BigDecimal rentAmount;

    private Integer stockQty;
    private Integer lowStockAlertQty;
    private Boolean active;
    private LocalDateTime createdAt;

    // TEXT, not the Hibernate-default VARCHAR(255): this is a comma-joined list of image URLs
    // (general photos, now possibly combined with several per-colour photos), which can exceed
    // 255 chars with just 4-5 uploads.
    @Column(columnDefinition = "TEXT")
    private String imageUrl;

    // The colour variant's own dedicated photo(s) — comma-joined when a colour has more than
    // one image — tracked separately from the general imageUrl list above (which also includes
    // them, for display) so Edit can tell them apart on reload. TEXT for the same reason as
    // imageUrl above.
    @Column(name = "color_photo_url", columnDefinition = "TEXT")
    private String colorPhotoUrl;

    @Column(columnDefinition = "TEXT")
    private String description;

    private Boolean featured;
    private Boolean festiveOffer;
    private Integer soldCount;
    private String subcategory;
    private Boolean rentalAvailable;

    @Column(name = "variant_attrs", columnDefinition = "TEXT")
    private String variantAttrs;

    // Groups every row belonging to the same parent product together — assigned once, shared
    // by every variant combination generated/edited together. The authoritative replacement for
    // grouping by category+SKU-prefix pattern-matching, which silently fragmented a single
    // product into several "families" whenever it had 2+ variant attributes (e.g. Colour+Size),
    // since the old heuristic only ever stripped the LAST "-XXX" suffix segment. Null for
    // products saved before this existed; callers fall back to the legacy heuristic only in
    // that case, so existing data keeps working without a migration.
    @Column(name = "family_id")
    private UUID familyId;

    @Column(name = "hsn_code")
    private String hsnCode;

    // GST rate applicable to this product (0, 5, 12, 18, 28 or null for exempt/unregistered).
    // Null means no GST is charged. Stored so historical invoices stay reproducible.
    @Column(name = "gst_rate", precision = 5, scale = 2)
    private java.math.BigDecimal gstRate;

    // When false: product can be billed regardless of stockQty; stock is not decremented.
    // Null treated as true for backward compat with pre-existing products.
    @Column(name = "track_stock")
    private Boolean trackStock;

    // Per-variant image URLs: JSON map keyed by "variantName|variantValue".
    // Null for products with no custom variant images (existing products unaffected).
    @Column(name = "variant_images", columnDefinition = "TEXT")
    private String variantImages;

    // Limited-time discount — applied on the storefront only.
    // discountType: "PERCENT" (e.g. 10 = 10% off) or "FLAT" (e.g. 50 = ₹50 off)
    // Active when discountEnabled=true AND current time is within [discountStart, discountEnd].
    // Null start/end = open-ended on that side.
    @Column(name = "discount_enabled")
    private Boolean discountEnabled;

    @Column(name = "discount_type")
    private String discountType;

    @Column(name = "discount_value", precision = 10, scale = 2)
    private java.math.BigDecimal discountValue;

    @Column(name = "discount_start")
    private LocalDateTime discountStart;

    @Column(name = "discount_end")
    private LocalDateTime discountEnd;

    @PrePersist
    public void prePersist() {
        this.createdAt = LocalDateTime.now();
        if (this.active == null) this.active = false;
        if (this.stockQty == null) this.stockQty = 0;
        if (this.lowStockAlertQty == null) this.lowStockAlertQty = 5;
        if (this.soldCount == null) this.soldCount = 0;
        if (this.featured == null) this.featured = false;
        if (this.festiveOffer == null) this.festiveOffer = false;
        if (this.rentalAvailable == null) this.rentalAvailable = false;
        if (this.productType == null) this.productType = "OTHER";
        if (this.trackStock == null) this.trackStock = true;
    }
}
