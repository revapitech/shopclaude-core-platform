package com.gosuas.core.repository;

import com.gosuas.core.entity.CustomerOtp;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

import java.time.LocalDateTime;
import java.util.Optional;
import java.util.UUID;

public interface CustomerOtpRepository extends JpaRepository<CustomerOtp, UUID> {
    Optional<CustomerOtp> findByTenantIdAndPhone(UUID tenantId, String phone);

    /**
     * Atomically replaces any existing OTP for (tenantId, phone) with a new one, in a single
     * statement — unlike a separate delete-then-insert, this can't race with Hibernate's flush
     * ordering (which flushes INSERTs before DELETEs and would violate the unique constraint
     * on tenant_id+phone) and can't race with a concurrent resend for the same number either.
     * The WHERE clause folds the resend cooldown into the same atomic operation: if a row
     * already exists and is newer than cooldownCutoff, the conflict update is skipped entirely
     * and this returns 0 — the caller treats that as "still in cooldown".
     */
    @Modifying
    @Query(value = """
            INSERT INTO customer_otp (id, tenant_id, phone, otp_hash, expires_at, attempt_count, created_at)
            VALUES (:id, :tenantId, :phone, :otpHash, :expiresAt, 0, :createdAt)
            ON CONFLICT (tenant_id, phone) DO UPDATE SET
                otp_hash = EXCLUDED.otp_hash,
                expires_at = EXCLUDED.expires_at,
                attempt_count = 0,
                created_at = EXCLUDED.created_at
            WHERE customer_otp.created_at <= :cooldownCutoff
            """, nativeQuery = true)
    int upsertOtp(@Param("id") UUID id,
                  @Param("tenantId") UUID tenantId,
                  @Param("phone") String phone,
                  @Param("otpHash") String otpHash,
                  @Param("expiresAt") LocalDateTime expiresAt,
                  @Param("createdAt") LocalDateTime createdAt,
                  @Param("cooldownCutoff") LocalDateTime cooldownCutoff);

    /**
     * Increments attemptCount in its own, immediately-committed transaction.
     *
     * CustomerAuthService.verifyOtp() is @Transactional and throws on a wrong OTP (to report
     * the failure to the caller) — a plain entity save() here would be rolled back along with
     * the rest of that transaction when the method throws, so the attempt counter would never
     * actually advance and MAX_ATTEMPTS could never trigger. REQUIRES_NEW runs this as its own
     * transaction that commits independently, before the outer one rolls back.
     */
    @Modifying
    @Transactional(propagation = Propagation.REQUIRES_NEW)
    @Query("UPDATE CustomerOtp o SET o.attemptCount = o.attemptCount + 1 WHERE o.id = :id")
    int incrementAttempt(@Param("id") UUID id);

    /** Same REQUIRES_NEW reasoning as incrementAttempt — deletes an expired/locked-out OTP
     * for real even though the caller's transaction throws (and rolls back) right after. */
    @Modifying
    @Transactional(propagation = Propagation.REQUIRES_NEW)
    @Query("DELETE FROM CustomerOtp o WHERE o.id = :id")
    void deleteByIdNow(@Param("id") UUID id);
}