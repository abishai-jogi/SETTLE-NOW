// Print the proposed SQL for review. This script has no database connection.
import {readFileSync} from "node:fs";
const sql=readFileSync(new URL("../settle-now-backend/migrations/003_delivery.sql",import.meta.url),"utf8");
const upi=readFileSync(new URL("../settle-now-backend/migrations/004_upi.sql",import.meta.url),"utf8");
const notifications=readFileSync(new URL("../settle-now-backend/migrations/005_notifications.sql",import.meta.url),"utf8");
const recovery=readFileSync(new URL("../settle-now-backend/migrations/006_recovery.sql",import.meta.url),"utf8");
const edits=readFileSync(new URL("../settle-now-backend/migrations/007_expense_edits.sql",import.meta.url),"utf8");
const recurring=readFileSync(new URL("../settle-now-backend/migrations/008_recurring.sql",import.meta.url),"utf8");
console.log(`BEGIN;
SET LOCAL search_path TO settle_now;
${sql}
${upi}
${notifications}
${recovery}
${edits}
${recurring}
REVOKE ALL ON recurring_expenses FROM anon, authenticated;
REVOKE ALL ON expense_edits FROM anon, authenticated;
REVOKE ALL ON ledger_requests, push_devices, push_events, upi_profiles, upi_claims, notifications, notification_settings FROM anon, authenticated;
COMMIT;
SELECT count(*) AS tables_ready, count(*) FILTER (WHERE rowsecurity) AS protected
FROM pg_tables WHERE schemaname='settle_now';`);
