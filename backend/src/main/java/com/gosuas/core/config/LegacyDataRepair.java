package com.gosuas.core.config;

import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.boot.CommandLineRunner;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

/**
 * One-time, idempotent data repairs for columns added to an already-populated table via
 * Hibernate's ddl-auto:update (this project has no Flyway/Liquibase — see
 * application-*.yml — so a new NOT-NULL-at-the-Java-level primitive column added by
 * `ALTER TABLE ... ADD COLUMN` leaves every PRE-EXISTING row with NULL in that column,
 * since plain ALTER TABLE ADD COLUMN has no way to know what value old rows should get).
 *
 * Runs once per application startup, after Hibernate's schema update has already added any
 * new columns (CommandLineRunners execute after the ApplicationContext — and therefore the
 * EntityManagerFactory / schema update — has fully initialized) and before the app is
 * generally considered ready to receive traffic. Each statement is a no-op on every run
 * after the first successful backfill (the WHERE clause then matches zero rows), so this
 * is safe to leave in place indefinitely rather than being a run-once migration script.
 */
@Component
@RequiredArgsConstructor
@Slf4j
public class LegacyDataRepair implements CommandLineRunner {

    private final JdbcTemplate jdbcTemplate;

    @Override
    public void run(String... args) {
        // ShopOrder.stockRestored is a primitive boolean (mirroring SalesReturn.stockRestored),
        // added to the pre-existing shop_order table. Any row that existed before this column
        // was added has NULL here, which Hibernate cannot hydrate into a primitive boolean —
        // it throws "Null value was assigned to a property ... of primitive type boolean" on
        // the very next read of that row (e.g. generateOrderNo() scanning today's orders during
        // checkout), not on write, which is why this can look like a checkout-only failure.
        //
        // false is correct for every row regardless of status: stock is only ever restored
        // inside ShopOrderCancellationService.cancelOrder(), which is only reachable when
        // isCancellable() has already passed (status PENDING or CONFIRMED). A legacy row whose
        // status is SHIPPED/DELIVERED/CANCELLED can never re-enter that method, so its
        // stockRestored value is never read by that logic again — there is no scenario where
        // backfilling false causes a duplicate stock restoration.
        int updated = jdbcTemplate.update(
                "UPDATE shop_order SET stock_restored = false WHERE stock_restored IS NULL");
        if (updated > 0) {
            log.warn("LegacyDataRepair: backfilled stock_restored=false on {} pre-existing shop_order row(s) "
                    + "that predated the cancellation feature's schema change.", updated);
        }

        // product.image_url / color_photo_url predate their TEXT columnDefinition (added when
        // colour variants gained multi-image support) — unlike adding a brand-new column,
        // Hibernate's ddl-auto:update does not reliably widen an EXISTING varchar(255) column
        // to TEXT (observed directly: no ALTER appeared in the startup log for either column).
        // ALTER COLUMN ... TYPE TEXT is itself idempotent in Postgres — a no-op once already
        // TEXT — so this is safe to run on every startup, same as the backfill above.
        jdbcTemplate.execute("ALTER TABLE product ALTER COLUMN image_url TYPE TEXT");
        jdbcTemplate.execute("ALTER TABLE product ALTER COLUMN color_photo_url TYPE TEXT");
    }
}
