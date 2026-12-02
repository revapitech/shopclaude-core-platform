package com.gosuas.core.repository;

import com.gosuas.core.entity.DamageStock;
import org.springframework.data.jpa.repository.JpaRepository;

import java.util.List;
import java.util.UUID;

public interface DamageStockRepository extends JpaRepository<DamageStock, UUID> {

    List<DamageStock> findAllByTenantIdOrderByCreatedAtDesc(UUID tenantId);

    // damageNo is globally unique (not scoped per tenant) in the schema, so the next sequence
    // number must be chosen by looking at every tenant's entries for the day, not just this
    // tenant's -- otherwise two tenants' first damage entry of the day both compute
    // "DMG-<date>-0001" and the second one's insert fails with a unique-constraint violation.
    List<DamageStock> findAllByDamageNoStartingWith(String prefix);
}
