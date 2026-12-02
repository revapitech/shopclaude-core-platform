package com.gosuas.core.repository;

import com.gosuas.core.entity.BillItem;
import org.springframework.data.jpa.repository.JpaRepository;

import java.util.UUID;

public interface BillItemRepository extends JpaRepository<BillItem, UUID> {
    // Used by ProductService.delete() to avoid hard-deleting a product/variant that has
    // already been sold — historical invoices must stay reproducible (BillItem snapshots its
    // own name/price/tax fields, so this is purely about not breaking the `product` FK).
    boolean existsByProduct_Id(UUID productId);
}
