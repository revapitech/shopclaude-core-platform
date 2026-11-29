package com.gosuas.core.repository;

import com.gosuas.core.entity.StorefrontCustomer;
import org.springframework.data.jpa.repository.JpaRepository;
import java.util.Optional;
import java.util.UUID;

public interface StorefrontCustomerRepository extends JpaRepository<StorefrontCustomer, UUID> {
    Optional<StorefrontCustomer> findByTenantIdAndPhone(UUID tenantId, String phone);
}