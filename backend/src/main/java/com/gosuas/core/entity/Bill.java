package com.gosuas.core.entity;

import jakarta.persistence.*;
import lombok.*;
import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

@Entity
@Getter @Setter @NoArgsConstructor @AllArgsConstructor @Builder
public class Bill {
    @Id
    @GeneratedValue(strategy = GenerationType.UUID)
    private UUID id;

    @Column(name = "tenant_id")
    private UUID tenantId;

    @Column(unique = true, nullable = false)
    private String billNo;

    private String customerName;
    private String customerMobile;
    private BigDecimal subTotal;
    private BigDecimal discountAmount;
    private BigDecimal grandTotal;
    private String paymentMode;
    private String paymentStatus;
    private LocalDateTime billDate;

    // GST breakdown — populated only when the tenant is GST-registered.
    // Null on older bills created before this feature was added.
    @Column(name = "taxable_amount", precision = 12, scale = 2)
    private BigDecimal taxableAmount;

    @Column(name = "cgst", precision = 12, scale = 2)
    private BigDecimal cgst;

    @Column(name = "sgst", precision = 12, scale = 2)
    private BigDecimal sgst;

    @Column(name = "igst", precision = 12, scale = 2)
    private BigDecimal igst;

    @Column(name = "total_gst", precision = 12, scale = 2)
    private BigDecimal totalGst;

    @OneToMany(mappedBy = "bill", cascade = CascadeType.ALL, orphanRemoval = true)
    @Builder.Default
    private List<BillItem> items = new ArrayList<>();

    @OneToMany(mappedBy = "bill", cascade = CascadeType.ALL, orphanRemoval = true)
    @Builder.Default
    private List<BillPayment> payments = new ArrayList<>();

    @PrePersist
    public void prePersist() {
        // LocalDateTime.now() silently inherits the JVM's default timezone, which differs
        // between environments (observed IST locally vs. an unconfigured VPS default) even
        // though every consumer of billDate (receipt printing, the Home dashboard's "today"
        // comparison) already assumes it's UTC. Anchor explicitly so that assumption always
        // holds, regardless of the server's OS/JVM timezone.
        this.billDate = LocalDateTime.now(ZoneOffset.UTC);
    }
}
