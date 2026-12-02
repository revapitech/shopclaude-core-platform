package com.gosuas.core.controller;

import com.gosuas.core.dto.ProductRequest;
import com.gosuas.core.entity.Product;
import com.gosuas.core.service.ProductService;
import lombok.RequiredArgsConstructor;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import java.util.List;
import java.util.UUID;

@RestController
@RequestMapping("/api/products")
@RequiredArgsConstructor
public class ProductController {
    private final ProductService productService;

    @PostMapping
    public Product create(@RequestBody ProductRequest request) {
        return productService.create(request);
    }

    @GetMapping
    public List<Product> list() {
        return productService.list();
    }

    @GetMapping("/barcode/{barcode}")
    public ResponseEntity<Product> findByBarcode(@PathVariable String barcode) {
        return productService.findByBarcodeOpt(barcode)
                .or(() -> productService.findBySkuOpt(barcode))
                .map(ResponseEntity::ok)
                .orElse(ResponseEntity.notFound().build());
    }

    @GetMapping("/sku/{sku}")
    public ResponseEntity<Product> findBySku(@PathVariable String sku) {
        return productService.findBySkuOpt(sku)
                .map(ResponseEntity::ok)
                .orElse(ResponseEntity.notFound().build());
    }

    // Unified Offline Billing entry point: accepts a barcode, variant SKU, or base SKU and
    // resolves to either a single product (EXACT) or the sibling variants to choose from
    // (AMBIGUOUS). See ProductService.lookup for the resolution order.
    @GetMapping("/lookup")
    public ResponseEntity<com.gosuas.core.dto.ProductLookupResponse> lookup(@RequestParam String code) {
        return productService.lookup(code)
                .map(ResponseEntity::ok)
                .orElse(ResponseEntity.notFound().build());
    }

    @PutMapping("/{id}/stock/{qty}")
    public Product updateStock(@PathVariable UUID id, @PathVariable Integer qty) {
        return productService.updateStock(id, qty);
    }

    @PutMapping("/{id}")
    public Product update(@PathVariable UUID id, @RequestBody ProductRequest request) {
        return productService.update(id, request);
    }

    // Returns 200 + {deactivated:true} when the product had order history and was deactivated
    // instead of deleted (historical bills/orders must stay intact); otherwise {deactivated:false}.
    @DeleteMapping("/{id}")
    public ResponseEntity<java.util.Map<String, Boolean>> delete(@PathVariable UUID id) {
        boolean deactivated = productService.delete(id);
        return ResponseEntity.ok(java.util.Map.of("deactivated", deactivated));
    }
}
