package com.gosuas.core.repository;

import com.gosuas.core.entity.SubscriptionPayment;
import org.springframework.data.jpa.repository.JpaRepository;

import java.util.Optional;
import java.util.UUID;

public interface SubscriptionPaymentRepository extends JpaRepository<SubscriptionPayment, UUID> {
    Optional<SubscriptionPayment> findByRazorpayPaymentId(String razorpayPaymentId);
}