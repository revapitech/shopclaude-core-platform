package com.gosuas.core.repository;

import com.gosuas.core.entity.CustomerOtp;
import org.springframework.data.jpa.repository.JpaRepository;
import java.util.Optional;
import java.util.UUID;

public interface CustomerOtpRepository extends JpaRepository<CustomerOtp, UUID> {
    Optional<CustomerOtp> findByTenantIdAndPhone(UUID tenantId, String phone);
    void deleteByTenantIdAndPhone(UUID tenantId, String phone);
}