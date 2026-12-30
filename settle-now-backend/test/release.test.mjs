// Run against local PostgreSQL with the Supabase role names already present.
// Create and remove only a unique disposable database owned by this test.
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";

const url = new URL(process.env.TEST_DATABASE_URL);
assert.equal(url.hostname, "127.0.0.1");
assert.match(url.pathname, /_test\d*$/);
assert.equal(url.search, "");
const admin = new pg.Client({connectionString:url.href});
const db = "release_" + randomBytes(10).toString("hex") + "_test";
const read = path => readFileSync(new URL(path, import.meta.url),"utf8");
const upgrade = execFileSync(process.execPath, [
  fileURLToPath(new URL("../../scripts/prepare-supabase.mjs",import.meta.url))
], {encoding:"utf8"});
await admin.connect();
let created=false, sql, server, pool;
try {
  await admin.query("CREATE DATABASE "+db);
  created=true;
  url.pathname="/"+db;
  process.env.DATABASE_URL=url.href;
  process.env.DB_SCHEMA="settle_now";
  delete process.env.VAPID_PRIVATE_KEY;
  sql=new pg.Client({connectionString:url.href});
  await sql.connect();
  await sql.query(read("../db/supabase-start.sql"));
  await sql.query("SET search_path TO settle_now");
  for (const file of ["003_delivery","004_upi","005_notifications"]) {
    await sql.query(read("../migrations/"+file+".sql"));
  }
  const [a,b,room,expense,payment]=Array.from({length:5},()=>randomUUID());
  const token=randomBytes(32).toString("hex");
  const digest=createHash("sha256").update(token).digest("hex");
  await sql.query("INSERT INTO users(id,name,created_at,updated_at) VALUES ($1,'Ann',1,1),($2,'Ben',1,1)",[a,b]);
  await sql.query("INSERT INTO login_sessions VALUES ($1,$2,now()+interval '1 hour')",[digest,a]);
  await sql.query("INSERT INTO rooms(id,name,invite_code,created_by,created_at,updated_at) VALUES ($1,'House','TEST77',$2,1,1)",[room,a]);
  await sql.query("INSERT INTO room_members(room_id,user_id,joined_at) VALUES ($1,$2,1),($1,$3,2)",[room,a,b]);
  await sql.query("INSERT INTO expenses(id,room_id,paid_by,amount_cents,description,created_at,updated_at) VALUES ($1,$2,$3,20000,'Milk',3,3)",[expense,room,a]);
  await sql.query("INSERT INTO expense_participants(expense_id,user_id,share_cents,updated_at) VALUES ($1,$2,10000,3),($1,$3,10000,3)",[expense,a,b]);
  await sql.query("INSERT INTO settlements(id,room_id,from_user,to_user,amount_cents,created_at,updated_at) VALUES ($1,$2,$3,$4,4000,4,4)",[payment,room,b,a]);

  const {default:app}=await import("../../api/settle.mjs");
  const {getPool}=await import("../src/db.js");
  pool=getPool();
  server=app.listen(0,"127.0.0.1");
  await new Promise(resolve=>server.once("listening",resolve));
  const api=(path,auth=false)=>fetch("http://127.0.0.1:"+server.address().port+"/api/"+path,
    {headers:auth?{Authorization:"Bearer "+token}:{}});
  const snapshot="rooms/"+room+"/snapshot";
  assert.equal((await api("health")).status,503);
  assert.equal((await api(snapshot)).status,401);
  console.log("Previous schema correctly reports unavailable. Signed-out access rejected.");
  const {upgrade008}=await import("../../scripts/release-008.mjs");
  await sql.query("ALTER TABLE settle_now.notifications DISABLE ROW LEVEL SECURITY");
  await assert.rejects(upgrade008,/Unexpected baseline/);
  await sql.query("ALTER TABLE settle_now.notifications ENABLE ROW LEVEL SECURITY");
  await sql.query("ALTER TABLE settle_now.push_devices RENAME COLUMN last_test TO old_last_test");
  await assert.rejects(upgrade008,{code:"42703"});
  assert.equal((await sql.query("SELECT to_regclass('settle_now.recurring_expenses') AS name")).rows[0].name,null);
  await sql.query("ALTER TABLE settle_now.push_devices RENAME COLUMN old_last_test TO last_test");
  console.log("Unexpected baseline refused and failed verification rolled back.");
  for(let pass=1;pass<=2;pass++) {
    await upgrade008();
    assert.equal((await api("health")).status,200);
    const response=await api(snapshot,true);
    assert.equal(response.status,200);
    const data=await response.json();
    assert.equal(data.members.length,2);
    assert.deepEqual(data.bills.map(item=>[item.id,item.amount_paise,item.revision]),[[expense,20000,0]]);
    assert.deepEqual(data.settlements.map(item=>[item.id,item.amount_paise]),[[payment,4000]]);
    assert.deepEqual(data.balances.nets,{[a]:6000,[b]:-6000});
    assert.deepEqual(data.schedules,[]);
    console.log("Migration pass",pass,"preserved session, ledger, payment and balances. RLS on 17/17 tables.");
  }
  const result=await sql.query(upgrade);
  assert.deepEqual(result.at(-1).rows[0],{tables_ready:"17",protected:"17"});
} finally {
  server?.close();
  await pool?.end();
  await sql?.end();
  if(created)await admin.query("DROP DATABASE "+db);
  await admin.end();
}
