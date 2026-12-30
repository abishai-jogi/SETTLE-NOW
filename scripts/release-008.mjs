// Production-only prepublish gate. Never migrate a preview database.
import {readFileSync} from "node:fs";
import {pathToFileURL} from "node:url";
import {getPool, verifySchema, withTransaction} from "../settle-now-backend/src/db.js";

const sql = ["006_recovery", "007_expense_edits", "008_recurring"].map(name =>
  readFileSync(new URL("../settle-now-backend/migrations/"+name+".sql",import.meta.url),"utf8"));
const required = ["users","rooms","room_members","expenses","expense_participants",
  "settlements","conflict_log","login_sessions","ledger_requests","push_devices",
  "push_events","upi_profiles","upi_claims","notifications","notification_settings"];

export async function upgrade008() {
  return withTransaction(async client => {
    const run = client.query.bind(client);
    await run("SET LOCAL lock_timeout='4s'; SET LOCAL statement_timeout='15s'");
    await run("SELECT pg_advisory_xact_lock(837013008)");
    const tables = async () => (await run(
      "SELECT tablename FROM pg_tables WHERE schemaname='settle_now' AND rowsecurity"
    )).rows.map(row=>row.tablename);
    const before = await tables();
    if (!required.every(name=>before.includes(name))) throw Error("Unexpected baseline");
    const {rows:[columns]}=await run(`SELECT
      EXISTS(SELECT FROM information_schema.columns WHERE table_schema='settle_now' AND table_name='users' AND column_name='recovery_digest') AS recovery,
      EXISTS(SELECT FROM information_schema.columns WHERE table_schema='settle_now' AND table_name='expenses' AND column_name='revision') AS revision`);
    if (!columns.recovery) await run(sql[0]);
    if (!columns.revision || !before.includes("expense_edits")) {
      await run(sql[1]);
      await run("REVOKE ALL ON expense_edits FROM anon, authenticated");
    }
    if (!before.includes("recurring_expenses")) {
      await run(sql[2]);
      await run("REVOKE ALL ON recurring_expenses FROM anon, authenticated");
    }
    const after = await tables();
    if (![...required,"expense_edits","recurring_expenses"].every(name=>after.includes(name)))
      throw Error("Missing RLS");
    await verifySchema(run);
  });
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href &&
    process.env.VERCEL_ENV==="production") {
  try {
    if (process.env.VERCEL_GIT_REPO_SLUG?.toLowerCase()!=="settle-now" ||
        process.env.VERCEL_GIT_REPO_OWNER?.toLowerCase()!=="abishai-jogi" ||
        process.env.VERCEL_GIT_COMMIT_REF!=="main" ||
        !/\.supabase\.(com|co)$/.test(new URL(process.env.DATABASE_URL).hostname))
      throw Error("Unexpected release target");
    await upgrade008();
    console.log("SettleNow production schema verified through 008.");
  } catch (error) {
    console.error("Production schema check failed",error.code || "check release target and schema");
    process.exitCode=1;
  } finally {
    await getPool().end();
  }
}
