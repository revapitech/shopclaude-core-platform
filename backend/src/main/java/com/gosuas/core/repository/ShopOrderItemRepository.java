package com.gosuas.core.repository;

import com.gosuas.core.entity.ShopOrderItem;
import org.springframework.data.jpa.repository.JpaRepository;

import java.util.UUID;

public interface ShopOrderItemRepository extends JpaRepository<ShopOrderItem, UUID> {
    // Used by ProductService.delete() alongside BillItemRepository — an online order's item
    // fully snapshots its own name/price (no FK to Product), so deleting the product can't
    // corrupt the order record, but we still avoid silently orphaning a sold variant's id.
    boolean existsByProductId(UUID productId);
}
