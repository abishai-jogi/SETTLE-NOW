/**
 * Integration tests — real Postgres, real HTTP against src/app.js.
 * Covers Part 3 integration criteria: exact shares persisted, 422-on-mismatch
 * writes nothing, nets sum to 0, pairwise consistency, settlement lifecycle,
 * expenses/balances agreement.
 *
 * Run with DATABASE_URL pointing at a disposable database:
 *   DATABASE_URL=postgres://... node test/integration.test.mjs
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { allocate } from "../src/lib/splitEngine.js";

// SAFETY: this suite TRUNCATES the database it runs against. Refuse to run
// against anything that is not an explicitly disposable *_test database,
// so a workspace DATABASE_URL (the live dev/prod data) can never be wiped.
const dbUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
let dbName = "";
try {
  dbName = decodeURIComponent(new URL(dbUrl || "").pathname.replace(/^\//, ""));
} catch { /* handled below */ }
if (!dbUrl || !/_test([0-9]*)$/.test(dbName)) {
  console.error(
    "Refusing to run: these tests TRUNCATE the target database.\n" +
    "Point TEST_DATABASE_URL (or DATABASE_URL) at a disposable *_test database, e.g.\n" +
    "  TEST_DATABASE_URL=postgres://user:pass@host:5432/settlenow_test node test/integration.test.mjs"
  );
  process.exit(1);
}
process.env.DATABASE_URL = dbUrl;
for (const key of ["VAPID_PUBLIC_KEY","VAPID_PRIVATE_KEY","CRON_SECRET"]) delete process.env[key];

const { query, getPool } = await import("../src/db.js");
const { default: app } = await import("../src/app.js");

const fs = await import("node:fs");
const path = await import("node:path");
const { fileURLToPath } = await import("node:url");

// ── bootstrap schema on the test DB ──
const here = path.dirname(fileURLToPath(import.meta.url));
await query(fs.readFileSync(path.join(here, "..", "db", "schema.sql"), "utf8"));
await query(fs.readFileSync(path.join(here, "..", "migrations", "002_split_settlement.sql"), "utf8"));
await query(fs.readFileSync(path.join(here,"..","migrations","003_delivery.sql"),"utf8"));
await query(fs.readFileSync(path.join(here,"..","migrations","004_upi.sql"),"utf8"));
await query(fs.readFileSync(path.join(here,"..","migrations","005_notifications.sql"),"utf8"));
await query(fs.readFileSync(path.join(here,"..","migrations","006_recovery.sql"),"utf8"));
await query(fs.readFileSync(path.join(here,"..","migrations","007_expense_edits.sql"),"utf8"));
await query(fs.readFileSync(path.join(here,"..","migrations","008_recurring.sql"),"utf8"));
await query("TRUNCATE conflict_log, settlements, expense_participants, expenses, room_members, rooms, users CASCADE");

// ── HTTP harness ──
const server = app.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const PORT = server.address().port;
const BASE = `http://127.0.0.1:${PORT}/api`;

const tokens = new Map();
async function api(method, url, body, token = tokens.get(body?.paid_by || body?.from_user || bob),headers={}) {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers, ...(token ? { Authorization: "Bearer " + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, headers: res.headers, body: json };
}

const uuid = () => crypto.randomUUID();

let passed = 0, failed = 0;
const failures = [];
function test(name, fn) {
  return fn()
    .then(() => { passed++; })
    .catch((err) => { failed++; failures.push({ name, err }); });
}

/* ── fixture: one room, 4 members ── */
const room = uuid();
const [alice, bob, carol, dave] = [uuid(), uuid(), uuid(), uuid()];
const now = Date.now();

await query(
  `INSERT INTO users (id, name, avatar_initials, color, created_at, updated_at) VALUES
   ($1,'Alice','A','#b0413e',$5,$5),($2,'Bob','B','#c0762c',$5,$5),
   ($3,'Carol','C','#c19b2c',$5,$5),($4,'Dave','D','#4a8c52',$5,$5)`,
  [alice, bob, carol, dave, now]
);
await query(
  `INSERT INTO rooms (id, name, invite_code, created_by, created_at, updated_at) VALUES ($1,'Test Room','TESTAA',$3,$2,$2)`,
  [room, now, alice]
);
for (const u of [alice, bob, carol, dave]) {
  const token = crypto.randomBytes(32).toString("hex");
  tokens.set(u, token);
  await query("INSERT INTO login_sessions VALUES ($1,$2,now()+interval '1 hour')", [crypto.createHash("sha256").update(token).digest("hex"), u]);
  await query(`INSERT INTO room_members (room_id, user_id, joined_at) VALUES ($1,$2,$3)`, [room, u, now]);
}

/* ── 12. EXACT shares persist; mismatched sum → 422 and writes nothing ── */
await test("12a. EXACT expense persists exact shares", async () => {
  const eid = uuid();
  const r = await api("POST", `/rooms/${room}/expenses`, {
    expense_id: eid,
    paid_by: alice,
    amount_paise: 10000,
    split_type: "EXACT",
    participant_ids: [alice, bob, carol],
    shares: [
      { user_id: alice, amount_paise: 6000 },
      { user_id: bob, amount_paise: 3000 },
      { user_id: carol, amount_paise: 1000 },
    ],
    description: "dinner",
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const parts = await query(
    `SELECT user_id, share_cents FROM expense_participants WHERE expense_id = $1 AND is_deleted = FALSE`,
    [eid]
  );
  const byUser = Object.fromEntries(parts.rows.map((p) => [p.user_id, Number(p.share_cents)]));
  assert.deepEqual(byUser, { [alice]: 6000, [bob]: 3000, [carol]: 1000 });
});

await test("12b. EXACT mismatch → 422 with allocate() code, writes nothing", async () => {
  const eid = uuid();
  const r = await api("POST", `/rooms/${room}/expenses`, {
    expense_id: eid,
    paid_by: alice,
    amount_paise: 10000,
    split_type: "EXACT",
    participant_ids: [alice, bob],
    shares: [
      { user_id: alice, amount_paise: 5000 },
      { user_id: bob, amount_paise: 4999 },
    ],
  });
  assert.equal(r.status, 422);
  assert.equal(r.body.code, "EXACT_SUM_MISMATCH");
  const parts = await query(`SELECT 1 FROM expense_participants WHERE expense_id = $1`, [eid]);
  const exp = await query(`SELECT 1 FROM expenses WHERE id = $1`, [eid]);
  assert.equal(parts.rows.length, 0, "no participant rows may be written");
  assert.equal(exp.rows.length, 0, "no expense row may be written");
});

await test("POST legacy amount rupees → accepted with Deprecation header", async () => {
  const eid = uuid();
  const r = await api("POST", `/rooms/${room}/expenses`, {
    expense_id: eid,
    paid_by: bob,
    amount: 999.99,
    split_among: [alice, bob, carol, dave],
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.headers.get("deprecation"), "true");
  const exp = await query(`SELECT amount_cents FROM expenses WHERE id = $1`, [eid]);
  assert.equal(Number(exp.rows[0].amount_cents), 99999);
});

/* ── mixed-type fixture: 4 members, 10 expenses (criterion 17) ── */
await test("17. expenses and balances agree on a mixed-split fixture", async () => {
  const ids = [alice, bob, carol, dave];
  const mk = (payer, paise, type, participants, shares) => ({
    expense_id: uuid(),
    paid_by: payer,
    amount_paise: paise,
    split_type: type,
    participant_ids: participants,
    shares,
    description: `${type}-${paise}`,
  });
  const expenses = [
    mk(alice, 10000, "EQUAL", ids),                                       // 2500 each
    mk(bob, 9999, "EQUAL", ids),                                           // 2500,2500,2500,2499
    mk(carol, 10000, "EXACT", [alice, bob], [
      { user_id: alice, amount_paise: 7000 }, { user_id: bob, amount_paise: 3000 },
    ]),                                                                     // alice pays carol 7000/3000
    mk(dave, 5000, "PERCENT", [alice, bob, carol], [
      { user_id: alice, percent: 50 }, { user_id: bob, percent: 30 }, { user_id: carol, percent: 20 },
    ]),
    mk(alice, 8000, "SHARES", [bob, carol, dave], [
      { user_id: bob, weight: 2 }, { user_id: carol, weight: 1 }, { user_id: dave, weight: 1 },
    ]),
    mk(bob, 12345, "EQUAL", [carol, dave]),                                // payer not participating
    mk(carol, 7777, "EQUAL", ids),
    mk(dave, 2500, "EXACT", [alice, dave], [
      { user_id: alice, amount_paise: 0 }, { user_id: dave, amount_paise: 2500 },
    ]),
    mk(alice, 6600, "PERCENT", ids, [
      { user_id: alice, percent: 10 }, { user_id: bob, percent: 20 },
      { user_id: carol, percent: 30 }, { user_id: dave, percent: 40 },
    ]),
    mk(bob, 4321, "SHARES", ids, [
      { user_id: alice, weight: 1 }, { user_id: bob, weight: 1 },
      { user_id: carol, weight: 1 }, { user_id: dave, weight: 2 },
    ]),
  ];
  for (const e of expenses) {
    const r = await api("POST", `/rooms/${room}/expenses`, e);
    assert.equal(r.status, 200, `${e.description}: ${JSON.stringify(r.body)}`);
  }

  // every participant row sums to its expense amount, exactly
  const sums = await query(
    `SELECT e.id, e.amount_cents, COALESCE(SUM(ep.share_cents), 0) AS part_sum
     FROM expenses e LEFT JOIN expense_participants ep
       ON ep.expense_id = e.id AND ep.is_deleted = FALSE
     WHERE e.room_id = $1 AND e.is_deleted = FALSE
     GROUP BY e.id, e.amount_cents`,
    [room]
  );
  for (const row of sums.rows) {
    assert.equal(Number(row.part_sum), Number(row.amount_cents), `participant sum mismatch on ${row.id}`);
  }

  // GET /expenses and GET /balances agree: nets derived from expenses payload
  const expRes = await api("GET", `/rooms/${room}/expenses`);
  assert.equal(expRes.status, 200);
  const bills = expRes.body.bills;
  assert.equal(bills.length, 12, "2 setup + 10 fixture expenses");
  const netsFromExpenses = {};
  for (const b of bills) {
    netsFromExpenses[b.payerId] = (netsFromExpenses[b.payerId] || 0) + b.amount_paise;
    for (const s of b.shares_paise) {
      netsFromExpenses[s.user_id] = (netsFromExpenses[s.user_id] || 0) - s.share_paise;
    }
  }
  const balRes = await api("GET", `/rooms/${room}/balances`);
  assert.equal(balRes.status, 200);
  const { nets, pairwise, suggestions, statuses, flags, summary } = balRes.body;
  for (const [uid2, v] of Object.entries(netsFromExpenses)) {
    assert.equal(nets[uid2], v, `net mismatch for ${uid2}`);
  }

  // 13. nets sum to exactly 0
  const netSum = Object.values(nets).reduce((a, b) => a + b, 0);
  assert.equal(netSum, 0, `nets must sum to 0, got ${netSum}`);

  // 14. pairwise consistent with nets: each member's net must equal the net
  // of their directional pairwise outstanding flows (inflow − outflow).
  const inflow = {}, outflow = {};
  for (const p of pairwise) {
    inflow[p.a] = (inflow[p.a] || 0) + p.owed_b_to_a_paise;      // b owes a
    outflow[p.a] = (outflow[p.a] || 0) + p.outstanding_a_to_b_paise; // a owes b
    inflow[p.b] = (inflow[p.b] || 0) + p.outstanding_a_to_b_paise;
    outflow[p.b] = (outflow[p.b] || 0) + p.owed_b_to_a_paise;
  }
  for (const u of Object.keys(nets)) {
    const pairNet = (inflow[u] || 0) - (outflow[u] || 0);
    assert.equal(nets[u], pairNet, `pairwise/nets inconsistency for ${u}`);
  }

  // suggestions sum == Σ|negative nets| and count ≤ n-1 among non-zero nets
  const nonZeroNets = Object.values(nets).filter((v) => v !== 0).length;
  assert.ok(suggestions.length <= Math.max(nonZeroNets - 1, 0), `too many suggestions: ${suggestions.length}`);
  const sugSum = suggestions.reduce((s, x) => s + x.amount_paise, 0);
  const debtSum = Object.values(nets).filter((v) => v < 0).reduce((s, v) => s - v, 0);
  assert.equal(sugSum, debtSum);

  // statuses consistent with nets
  for (const [uid2, v] of Object.entries(nets)) {
    assert.equal(statuses[uid2], v < 0 ? "owes" : v > 0 ? "owed" : "settled");
  }
  assert.ok(flags);
  assert.equal(summary.expense_count, bills.length);
});

/* ── 15. settlement lifecycle: PENDING → COMPLETED clears flag; VOID restores ── */
await test("15. lifecycle: PENDING reduces balance + flags; COMPLETED clears flag; VOID restores", async () => {
  // Establish an actual debt independent of the preceding split fixtures.
  const fronted = await api("POST", "/rooms/" + room + "/expenses", {
    expense_id: uuid(), paid_by: alice, amount_paise: 200000,
    participant_ids: [bob], payer_participates: false,
  });
  assert.equal(fronted.status, 200);
  // capture the pre-settlement net difference as the VOID-restore baseline
  const pre = await api("GET", `/rooms/${room}/balances`);
  const baseline = pre.body.nets[alice] - pre.body.nets[bob];

  const r = await api("POST", `/rooms/${room}/settlements`, {
    settlement_id: uuid(),
    from_user: bob,
    to_user: alice,
    amount_paise: 5000,
    status: "PENDING",
    method: "CASH",
    note: "cash",
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const sid = r.body.settlement_id;

  // bob owes alice 5000 less, partially_settled both
  let b = await api("GET", `/rooms/${room}/balances`);
  assert.equal(b.body.nets[bob], pre.body.nets[bob] + 5000);
  assert.equal(b.body.nets[alice], pre.body.nets[alice] - 5000);
  const beforePending = b.body.nets[alice] - b.body.nets[bob];
  assert.equal(b.body.flags[bob].partially_settled, true);
  assert.equal(b.body.flags[alice].partially_settled, true);
  assert.equal(b.body.summary.pending_count, 1);

  // confirm → still cleared against balance, flag gone
  const p = await api("PATCH", `/rooms/${room}/settlements/${sid}`, { status: "COMPLETED" });
  assert.equal(p.status, 200);
  b = await api("GET", `/rooms/${room}/balances`);
  assert.equal(b.body.flags[bob].partially_settled, false);
  assert.equal(b.body.flags[alice].partially_settled, false);
  assert.equal(b.body.nets[alice] - b.body.nets[bob], beforePending, "COMPLETED must keep reducing the balance");
  assert.equal(b.body.summary.pending_count, 0);
  assert.equal(b.body.summary.settled_count, 1);

  // VOID → full outstanding restored to the pre-settlement baseline
  const v = await api("PATCH", `/rooms/${room}/settlements/${sid}`, { status: "VOID" });
  assert.equal(v.status, 200);
  b = await api("GET", `/rooms/${room}/balances`);
  assert.equal(b.body.nets[alice] - b.body.nets[bob], baseline, "VOID restores the pre-settlement net difference");

  // DELETE single → also VOID
  const sid2 = (await api("POST", `/rooms/${room}/settlements`, {
    settlement_id: uuid(), from_user: bob, to_user: alice, amount_paise: 1000, status: "PENDING",
  })).body.settlement_id;
  const d = await api("DELETE", `/rooms/${room}/settlements/${sid2}`);
  assert.equal(d.status, 200);
  b = await api("GET", `/rooms/${room}/balances`);
  assert.equal(b.body.nets[alice] - b.body.nets[bob], baseline, "voided single settlement restores baseline");
});

/* ── payer_participates = FALSE ── */
await test("payer_participates=false: full amount divides among participants", async () => {
  const before = (await api("GET", `/rooms/${room}/balances`)).body.nets;
  const eid = uuid();
  const r = await api("POST", `/rooms/${room}/expenses`, {
    expense_id: eid,
    paid_by: alice,
    amount_paise: 100000,
    payer_participates: false,
    split_type: "EQUAL",
    participant_ids: [bob, carol, dave],
  });
  assert.equal(r.status, 200);
  const parts = await query(
    `SELECT user_id, share_cents FROM expense_participants WHERE expense_id = $1 AND is_deleted = FALSE`,
    [eid]
  );
  const byUser = Object.fromEntries(parts.rows.map((p) => [p.user_id, Number(p.share_cents)]));
  // Expected division comes from the shared engine — remainder to the
  // lexicographically first participant id, payer excluded entirely.
  const expected = allocate({ amountPaise: 100000, userIds: [bob, carol, dave], type: "EQUAL" });
  assert.equal(expected.ok, true);
  assert.deepEqual(byUser, Object.fromEntries(expected.shares.map((s) => [s.user_id, s.share_paise])));
  assert.ok(!(alice in byUser), "payer must not be a participant");
  // Payer is credited the full amount; each participant owes exactly their share.
  const after = (await api("GET", `/rooms/${room}/balances`)).body.nets;
  assert.equal(after[alice] - before[alice], 100000, "payer must be credited the full amount");
  for (const [uid2, share] of Object.entries(byUser)) {
    assert.equal(after[uid2] - before[uid2], -share, `participant ${uid2} must be debited their exact share`);
  }
});

/* ── GET settlements exposes lifecycle fields ── */
await test("GET settlements returns status/method/note and paise", async () => {
  const r = await api("GET", `/rooms/${room}/settlements`);
  assert.equal(r.status, 200);
  assert.ok(r.body.settlements.length >= 2);
  for (const s of r.body.settlements) {
    assert.ok(["PENDING", "COMPLETED", "VOID"].includes(s.status));
    assert.ok(["UPI", "CASH", "OTHER"].includes(s.method));
    assert.ok(Number.isSafeInteger(s.amount_paise));
  }
});

await test("shared login, room access, clear protection, deletion and logout", async () => {
  const credentials = {name: "Sam", password: "test passphrase"};
  const create = await api("POST", "/auth/signup", credentials, null);
  assert.equal(create.status, 200);
  const { token, user } = create.body;
  assert.equal((await api("POST", "/auth/signup", credentials, null)).status, 409);
  assert.equal((await api("POST", "/auth/login", {...credentials,password:"wrong password"}, null)).status, 401);
  assert.equal((await api("GET", "/rooms/" + room, null, null)).status, 401);
  assert.equal((await api("GET", "/rooms/" + room, null, token)).status, 403);
  const own = (await api("POST", "/rooms/create", {name:"Flat"}, token)).body.ledger;
  assert.equal(own.created_by, user.id);
  const path = "/rooms/" + own.id;
  assert.equal((await api("POST", "/rooms/join", {invite_code:own.invite_code.toLowerCase()})).status, 200);
  assert.equal((await api("DELETE", path, {user_id:user.id})).status, 403);
  assert.equal((await api("DELETE", path + "/expenses")).status, 404);
  const bill = {expense_id:uuid(), paid_by:user.id, amount_paise:1000, participant_ids:[user.id,bob]};
  assert.equal((await api("POST",path+"/expenses",bill,token)).status,200);
  // Only the debtor can record this pair's payment, even if both are members.
  const payment = {settlement_id:uuid(),from_user:bob,to_user:user.id,amount_paise:500};
  assert.equal((await api("POST",path+"/settlements",payment,token)).status,403);
  assert.equal((await api("POST",path+"/settlements",{...payment,from_user:user.id,to_user:bob},token)).status,409);
  assert.equal((await api("POST",path+"/settlements",{...payment,amount_paise:501})).status,409);
  assert.equal((await api("POST",path+"/settlements",{...payment,amount_paise:0})).status,400);
  assert.equal((await api("GET",path+"/balances")).body.nets[bob],-500);
  const settle = () => api("POST",path+"/settlements",{settlement_id:uuid(),from_user:bob,to_user:user.id,amount_paise:500});
  const results = await Promise.all([settle(),settle()]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  assert.equal((await api("GET",path+"/balances")).body.nets[bob],0);
  assert.equal((await api("POST", path + "/expenses", {paid_by:user.id,participant_ids:[bob]},tokens.get(bob))).status, 403);
  const other = (await api("POST", "/auth/login", credentials, null)).body;
  assert.equal(other.user.id, user.id);
  assert.equal((await api("GET","/me/rooms",null,other.token)).body.rooms[0].id, own.id);
  assert.equal((await api("DELETE",path,{},token)).status, 200);
  assert.equal((await api("GET","/me/rooms",null,other.token)).body.rooms[0].deleted,true);
  assert.equal((await api("POST","/auth/logout",{},token)).status,204);
  assert.equal((await api("GET","/me/rooms",null,token)).status,401);
});

await test("Supabase verifies TLS even if the URL requests insecure mode", async () => {
  const {connectionOptions}=await import("../src/db.js");
  const opts=connectionOptions("postgresql://postgres@sample.pooler.supabase.com:6543/postgres?sslmode=disable");
  assert.equal(opts.ssl.rejectUnauthorized,true);
  assert.ok(!opts.connectionString.includes("sslmode"));
});

await test("Five roommates, idempotency, authorization, outbox and reminders",async ()=>{
  const {drain,reminders}=await import("../src/delivery.js");
  const {generateVAPIDKeys,generateRequestDetails}=await import("web-push");
  const people=[alice,bob,carol,dave];
  const created=(await api("POST","/rooms/create",{name:"House"},tokens.get(alice))).body.ledger;
  const path="/rooms/"+created.id;
  const fifth=(await api("POST","/auth/signup",{name:"Eve",password:uuid()},null)).body;
  people.push(fifth.user.id);
  tokens.set(fifth.user.id,fifth.token);
  assert.equal((await api("GET",path+"/snapshot",null,fifth.token)).status,403);
  for(const person of people.slice(1)) {
    assert.equal((await api("POST","/rooms/join",{invite_code:created.invite_code},tokens.get(person))).status,200);
  }
  const keys=generateVAPIDKeys();
  const device={endpoint:"https://fcm.googleapis.com/fcm/send/"+uuid(),keys:{p256dh:keys.publicKey,auth:crypto.randomBytes(16).toString("base64url")}};
  const signing=generateVAPIDKeys();
  const encrypted=generateRequestDetails(device,"private test",{
    vapidDetails:{...signing,subject:"mailto:test@example.org"},timeout:6000,TTL:3600
  });
  assert.equal(encrypted.body.includes("private test"),false);
  assert.ok(encrypted.headers.Authorization);
  assert.equal((await api("GET","/reminders")).status,401);
  assert.equal((await api("POST","/push/enable",{...device,endpoint:"http://localhost"})).status,400);
  Object.assign(process.env,{VAPID_PUBLIC_KEY:keys.publicKey,VAPID_PRIVATE_KEY:keys.privateKey,VAPID_SUBJECT:"mailto:test@example.org"});
  for(const person of people){
    device.endpoint="https://fcm.googleapis.com/fcm/send/"+person;
    assert.equal((await api("POST","/push/enable",device,tokens.get(person))).status,204);
  }
  delete process.env.VAPID_PRIVATE_KEY; // Capture delivery locally, never contact a provider.
  const expense={expense_id:uuid(),paid_by:alice,amount_paise:50000,participant_ids:people};
  const post=b=>api("POST",path+"/expenses",b);
  assert.equal((await post({...expense,amount_paise:true})).status,422);
  const [first,retry]=await Promise.all([post(expense),post(expense)]);
  assert.equal(first.status,200);
  assert.deepEqual(first.body,retry.body);
  assert.deepEqual(first.body.shares.map(s=>s.share_paise),Array(5).fill(10000));
  assert.equal((await post({...expense,amount_paise:12300})).status,409);
  const pay={settlement_id:uuid(),from_user:bob,to_user:alice,amount_paise:4000};
  const payment=b=>api("POST",path+"/settlements",b);
  assert.equal((await api("POST",path+"/settlements",pay,tokens.get(carol))).status,403);
  assert.equal((await payment({...pay,amount_paise:10001})).status,409);
  assert.equal((await payment(pay)).status,200);
  assert.equal((await payment(pay)).status,200);
  const snap=async person=>(await api("GET",path+"/snapshot",null,tokens.get(person))).body;
  assert.equal((await snap(alice)).balances.nets[bob],-6000);
  const rest={...pay,settlement_id:uuid(),amount_paise:6000};
  assert.equal((await payment(rest)).status,200);
  assert.equal((await payment(rest)).status,200);
  for(const person of people){
    const state=await snap(person);
    assert.equal(state.bills.length,1);
    assert.equal(state.settlements.length,2);
    assert.deepEqual(people.map(id=>state.balances.nets[id]),[30000,0,-10000,-10000,-10000]);
  }
  const sent=[];
  const capture=async (sub,payload)=>{
    sent.push([sub.endpoint.split("/").pop(),JSON.parse(payload).kind]);
    assert.ok(!payload.includes("50000"));
  };
  await Promise.all([drain(capture),drain(capture)]);
  await drain(capture);
  for(const kind of ["expense","partial","cleared"]){
    assert.deepEqual(sent.filter(x=>x[1]===kind).map(x=>x[0]).sort(),
      (kind==="expense"?people.slice(1):[alice,bob]).sort());
  }
  assert.equal(sent.length,8);
  await query("UPDATE expenses SET created_at=created_at-90000000 WHERE id=$1",[expense.expense_id]);
  await reminders(); await reminders();
  await drain(capture);
  assert.deepEqual(sent.filter(x=>x[1]==="reminder").map(x=>x[0]).sort(),people.slice(2).sort());
  const thirds=await post({...expense,expense_id:uuid(),participant_ids:people.slice(0,3),amount_paise:10000});
  assert.deepEqual(thirds.body.shares.map(s=>s.share_paise).sort(),[3300,3300,3400]);
  await drain(async()=>{throw Object.assign(new Error(),{statusCode:410});});
  assert.equal((await snap(bob)).bills.length,2);
});

await test("UPI profile privacy, claim races, recipient-only receipt and payment invariants",async()=>{
  const act=(person,method,url,data)=>api(method,url,data,tokens.get(person));
  for(const user of [alice,bob]) {
    await query("DELETE FROM push_devices WHERE session_digest IN (SELECT digest FROM login_sessions WHERE user_id=$1)",[user]);
    await query("INSERT INTO push_devices(session_digest,endpoint,keys) SELECT digest,$2,'{}' FROM login_sessions WHERE user_id=$1 LIMIT 1",[user,"https://example.invalid/"+user]);
  }
  const profile=vpa=>act(alice,"PUT","/me/upi",{vpa});
  for(const value of ["wrong","abc@@bank","test@bank&am=1","abc @bank",null,123])
    assert.equal((await profile(value)).status,422);
  assert.equal((await profile("fake.one@demo")).status,200);
  const created=(await act(alice,"POST","/rooms/create",{name:"QA UPI"})).body.ledger;
  const room="/rooms/"+created.id;
  const address=()=>act(bob,"GET",room+"/upi/"+alice);
  assert.equal((await address()).status,403);
  for(const user of [bob,carol])
    assert.equal((await act(user,"POST","/rooms/join",{invite_code:created.invite_code})).status,200);
  assert.equal((await address()).status,403);
  const bill=(payer,other,amount_paise)=>act(payer,"POST",room+"/expenses",{
    expense_id:uuid(),paid_by:payer,amount_paise,participant_ids:[other]});
  assert.equal((await bill(alice,bob,10000)).status,200);
  assert.equal((await act(carol,"GET",room+"/upi/"+alice)).status,403);
  const snap=async person=>(await act(person,"GET",room+"/snapshot")).body;
  assert.ok(!JSON.stringify(await snap(bob)).includes("fake.one"));
  const claim={reference:uuid(),recipient:alice,revision:(await address()).body.profile.revision,amountPaise:4000};
  const send=(fields={})=>act(bob,"POST",room+"/claims",{...claim,...fields});
  const resolve=(person,state="CONFIRMED")=>act(person,"PATCH",room+"/claims/"+claim.reference,{state});
  const manual=method=>act(bob,"POST",room+"/settlements",{
    settlement_id:uuid(),from_user:bob,to_user:alice,amount_paise:4000,method});
  assert.equal((await manual("UPI")).status,422);
  await profile("new.id@demo");
  assert.equal((await send()).status,409);
  claim.revision=(await address()).body.profile.revision;
  for(const amountPaise of [0,-1,2.5,"100",10001])
    assert.ok([409,422].includes((await send({amountPaise})).status));
  assert.equal((await send()).status,200);
  assert.equal((await resolve(bob,"CANCELLED")).status,200);
  assert.equal((await resolve(alice)).status,409);
  claim.reference=uuid();
  assert.equal((await send()).status,200);
  assert.equal((await resolve(alice,"DECLINED")).status,200);
  claim.reference=uuid();
  for(const response of await Promise.all([send(),send()])) assert.equal(response.status,200);
  assert.equal((await send({amountPaise:2000})).status,409);
  assert.equal((await send({reference:uuid()})).status,409);
  assert.equal((await manual("CASH")).status,409);
  assert.equal((await snap(alice)).claims.length,1);
  assert.equal((await snap(carol)).claims.length,0);
  assert.equal((await snap(bob)).balances.nets[bob],-10000);
  assert.equal((await snap(bob)).settlements.length,0);
  for(const person of [bob,carol,dave]) assert.equal((await resolve(person)).status,403);
  for(const response of await Promise.all([resolve(alice),resolve(alice)])) assert.equal(response.status,200);
  assert.equal((await act(bob,"DELETE",room+"/settlements/"+claim.reference)).status,403);
  for(const user of [bob,alice,carol]){
    const data=await snap(user);
    assert.equal(data.settlements.length,1);
    assert.equal(data.balances.nets[bob],-6000);
    assert.equal(data.claims.length,0);
  }
  const events=await query("SELECT kind FROM push_events WHERE entry_id=$1",[claim.reference]);
  assert.deepEqual(events.rows.map(e=>e.kind).sort(),["partial","partial"]);
  claim.reference=uuid(); claim.amountPaise=6000;
  assert.equal((await send()).status,200);
  assert.equal((await bill(bob,alice,1000)).status,200);
  assert.equal((await resolve(alice)).status,409);
  assert.equal((await snap(alice)).balances.nets[bob],-5000);
  assert.equal((await resolve(alice,"DECLINED")).status,200);
  claim.reference=uuid(); claim.amountPaise=5000;
  assert.equal((await send()).status,200);
  assert.equal((await resolve(alice)).status,200);
  assert.equal((await snap(bob)).balances.nets[bob],0);
  assert.equal((await address()).status,403);
  assert.equal((await profile("")).status,200);
  assert.equal((await act(alice,"GET","/me/upi")).body.vpa,"");
});

await test("Private inbox, joins, room mute, quiet hours, notification test and dismissal",async()=>{
  const {sendTest}=await import("../src/delivery.js");
  const act=(user,method,path,body)=>api(method,path,body,tokens.get(user));
  const inbox=async user=>(await act(user,"GET","/notifications")).body;
  assert.equal((await api("GET","/notifications",null,null)).status,401);
  assert.ok((await inbox(bob)).some(n=>n.kind==="declined"));
  assert.ok((await inbox(alice)).every(n=>n.kind!=="claimed" || !n.unread));
  assert.ok((await inbox(alice)).some(n=>n.kind==="cancelled"));
  const room=(await act(alice,"POST","/rooms/create",{name:"Alert room"})).body.ledger;
  const join=()=>act(bob,"POST","/rooms/join",{invite_code:room.invite_code});
  await join(); await join();
  const entries=async user=>(await inbox(user)).filter(n=>n.room===room.id);
  const joined=await entries(alice);
  assert.equal(joined.length,1);
  assert.equal(joined[0].kind,"joined");
  assert.equal((await entries(carol)).length,0);
  const read=user=>act(user,"POST","/notifications/read",{ids:[joined[0].id]});
  await read(bob);
  assert.equal((await entries(alice))[0].unread,true);
  await read(alice);
  assert.equal((await entries(alice))[0].unread,false);
  const settings=(user,overrides)=>act(user,"PUT","/notifications/preferences",{
    muted:[],reminders:true,start:null,end:null,zone:"Asia/Kolkata",...overrides});
  assert.equal((await settings(carol,{muted:[room.id]})).status,422);
  assert.equal((await settings(bob,{zone:"unknown"})).status,422);
  assert.equal((await settings(bob,{muted:[room.id]})).status,204);
  const status=await act(bob,"POST","/push/status",{});
  assert.deepEqual(status.body.preferences.muted,[room.id]);
  async function expense(count){
    const id=uuid();
    const data={expense_id:id,paid_by:alice,amount_paise:1000,participant_ids:[bob]};
    for(let i=0;i<2;i++)assert.equal((await act(alice,"POST","/rooms/"+room.id+"/expenses",data)).status,200);
    assert.equal((await entries(bob)).filter(n=>n.entry===id).length,1);
    assert.equal((await query("SELECT 1 FROM push_events WHERE entry_id=$1",[id])).rowCount,count);
  }
  await expense(0);
  const clock=offset=>new Date(Date.now()+offset*60000).toISOString().slice(11,16);
  assert.equal((await settings(bob,{zone:"UTC",start:clock(-60),end:clock(60)})).status,204);
  await expense(0);
  assert.equal((await settings(bob,{zone:"UTC",start:clock(60),end:clock(120)})).status,204);
  await expense(1);
  const fake={id:uuid(),endpoint:"https://fcm.googleapis.com/fake",keys:{}};
  assert.equal(await sendTest(fake,async(_,body)=>assert.deepEqual(JSON.parse(body),{kind:"test"})),202);
  assert.equal(await sendTest(fake,async()=>{throw {statusCode:410};}),410);
  assert.equal(await sendTest(fake,async()=>{throw {statusCode:500};}),502);
  const {generateVAPIDKeys}=await import("web-push");
  const keys=generateVAPIDKeys();
  const endpoint="https://fcm.googleapis.com/fcm/send/"+uuid();
  process.env.VAPID_PRIVATE_KEY=keys.privateKey;
  try {
    const device={endpoint,keys:{p256dh:keys.publicKey,auth:crypto.randomBytes(16).toString("base64url")}};
    assert.equal((await act(bob,"POST","/push/enable",device)).status,204);
    assert.equal((await act(bob,"POST","/push/status",{endpoint})).body.enabled,true);
    await query("UPDATE push_devices SET last_test=now() WHERE endpoint=$1",[endpoint]);
    for(const user of [alice,bob]) assert.equal((await act(user,"POST","/push/test",{endpoint})).status,429);
    assert.equal((await act(bob,"POST","/push/disable",{endpoint})).status,204);
  } finally {delete process.env.VAPID_PRIVATE_KEY;}
});

await test("Recovery requires proof, rotates once and revokes all sessions without losing rooms",async()=>{
  const name="Recover "+uuid(), password=uuid();
  const signup=await api("POST","/auth/signup",{name,password},null);
  const {user,token}=signup.body;
  const second=(await api("POST","/auth/login",{name,password},null)).body.token;
  const ledger=(await api("POST","/rooms/create",{name:"Keep me"},token)).body.ledger;
  const generate=(pw,t=token)=>api("POST","/me/recovery-code",{password:pw},t);
  assert.equal((await generate(password,null)).status,401);
  assert.equal((await generate(uuid())).status,400);
  const old=(await generate(password)).body.recoveryCode;
  const code=(await generate(password)).body.recoveryCode;
  assert.notEqual(old,code);
  const stored=(await query("SELECT recovery_digest FROM users WHERE id=$1",[user.id])).rows[0];
  assert.equal(stored.recovery_digest,crypto.createHash("sha256").update(code).digest("hex"));
  const next=uuid();
  const reset=(changes={})=>api("POST","/auth/reset",{name,code,password:next,...changes},null);
  const invalid=await reset({code:old});
  assert.equal(invalid.status,400);
  assert.deepEqual((await reset({name:uuid()})).body,invalid.body);
  assert.equal((await reset({code:ledger.invite_code})).status,400);
  assert.equal((await reset({password:"short"})).status,400);
  assert.equal((await api("GET","/auth/session",null,second)).status,200);
  const results=await Promise.all([reset(),reset({name:name.toUpperCase(),code:code.toLowerCase().replaceAll("-","")})]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,400]);
  const success=results.find(r=>r.status===200).body;
  assert.ok(success.recoveryCode && success.recoveryCode!==code && !success.token);
  assert.equal((await reset()).status,400);
  for(const t of [token,second])assert.equal((await api("GET","/auth/session",null,t)).status,401);
  assert.equal((await api("POST","/auth/login",{name,password},null)).status,401);
  const login=await api("POST","/auth/login",{name,password:next},null);
  assert.equal(login.body.user.id,user.id);
  assert.equal((await api("GET","/me/rooms",null,login.body.token)).body.rooms[0].id,ledger.id);
  assert.equal((await reset({code:success.recoveryCode,password:uuid()})).status,200);
});

await test("Room settings protect balances, revoke old codes and keep history",async()=>{
  const ledger=(await api("POST","/rooms/create",{name:"Flat"},tokens.get(alice))).body.ledger;
  const path="/rooms/"+ledger.id;
  const join=(person,code)=>api("POST","/rooms/join",{invite_code:code},tokens.get(person));
  const change=(person,body)=>api("PATCH",path+"/settings",body,tokens.get(person));
  const read=(person=alice)=>api("GET",path+"/snapshot",null,tokens.get(person));
  for(const person of [bob,carol])assert.equal((await join(person,ledger.invite_code)).status,200);
  for(const action of ["rename","remove","rotate"])assert.equal((await change(bob,{action,member:carol,name:"Mine"})).status,403);
  assert.equal((await change(alice,{action:"rename",name:"  Home  "})).status,200);
  assert.equal((await change(alice,{action:"rotate"})).status,200);
  const current=(await read()).body.ledger;
  assert.equal(current.name,"Home");
  assert.notEqual(current.invite_code,ledger.invite_code);
  assert.equal((await join(dave,ledger.invite_code)).status,404);
  const bill=async(payer,other)=>{
    const expense_id=uuid();
    assert.equal((await api("POST",path+"/expenses",{expense_id,paid_by:payer,participant_ids:[other],amount_paise:10000})).status,200);
    return expense_id;
  };
  await bill(alice,bob);
  const prior=await bill(bob,carol);
  assert.equal((await read()).body.balances.nets[bob],0);
  assert.equal((await change(bob,{action:"leave"})).status,409);
  assert.equal((await change(alice,{action:"remove",member:bob})).status,409);
  for(const [from_user,to_user] of [[bob,alice],[carol,bob]]){
    assert.equal((await api("POST",path+"/settlements",{settlement_id:uuid(),from_user,to_user,amount_paise:10000})).status,200);
  }
  assert.equal((await change(alice,{action:"remove",member:bob})).status,200);
  assert.equal((await read(bob)).status,403);
  const tombstone=(await api("GET","/me/rooms",null,tokens.get(bob))).body.rooms.find(r=>r.id===ledger.id);
  assert.ok(tombstone.deleted&&!tombstone.inviteCode&&!tombstone.name);
  const after=(await read()).body;
  assert.ok(after.former.some(p=>p.id===bob)&&after.bills.some(b=>b.id===prior));
  assert.equal((await join(bob,current.invite_code)).status,404);
  assert.equal((await change(alice,{action:"leave"})).status,422);
  assert.equal((await change(alice,{action:"leave",successor:carol})).status,200);
  assert.equal((await read(carol)).body.ledger.created_by,carol);
  assert.equal((await read()).status,403);
});

await test("Expense deletion and undo serialize, expire and keep actual payments",async()=>{
  const ledger=(await api("POST","/rooms/create",{name:"Undo"},tokens.get(alice))).body.ledger;
  const path="/rooms/"+ledger.id;
  await api("POST","/rooms/join",{invite_code:ledger.invite_code},tokens.get(bob));
  const expense_id=uuid();
  const visibility=(user,action,revision)=>api("PATCH",path+"/expenses/"+expense_id+"/visibility",{action,revision},tokens.get(user));
  const read=async(user=alice)=>(await api("GET",path+"/snapshot",null,tokens.get(user))).body;
  await api("POST",path+"/expenses",{expense_id,paid_by:alice,participant_ids:[alice,bob],amount_paise:10000});
  await api("POST",path+"/settlements",{settlement_id:uuid(),from_user:bob,to_user:alice,amount_paise:2000});
  assert.equal((await visibility(bob,"delete",0)).status,403);
  assert.equal((await visibility(alice,"delete",1)).status,409);
  const twice=await Promise.all([visibility(alice,"delete",0),visibility(alice,"delete",0)]);
  assert.deepEqual(twice.map(x=>x.status).sort(),[200,409]);
  const result=await read();
  assert.equal(result.bills.length,0);
  assert.equal(result.removedBills[0].revision,1);
  assert.equal(result.balances.nets[bob],2000);
  assert.equal((await read(bob)).removedBills.length,0);
  assert.equal((await visibility(bob,"undo",1)).status,403);
  assert.equal((await visibility(alice,"undo",1)).status,200);
  assert.equal((await visibility(alice,"undo",1)).status,409);
  const restored=await read();
  assert.equal(restored.balances.nets[bob],-3000);
  assert.equal(restored.settlements.length,1);
  assert.equal((await visibility(alice,"delete",2)).status,200);
  await query("UPDATE expenses SET updated_at=updated_at-61000 WHERE id=$1",[expense_id]);
  assert.equal((await visibility(alice,"undo",3)).status,409);
  assert.equal((await read()).removedBills.length,0);
});

await test("Monthly schedules are payer-only, calendar-based and atomic across devices", async()=>{
  const ledger=(await api("POST","/rooms/create",{name:"Rent"},tokens.get(alice))).body.ledger;
  const path="/rooms/"+ledger.id;
  await api("POST","/rooms/join",{invite_code:ledger.invite_code},tokens.get(bob));
  const snapshot=async(user=alice)=>(await api("GET",path+"/snapshot",null,tokens.get(user))).body;
  const manage=async(body,user=alice)=>(await api("POST",path+"/recurring",body,tokens.get(user))).status;
  const expense={expense_id:uuid(),paid_by:alice,amount_paise:90000,description:"Rent",participant_ids:[alice,bob]};
  assert.equal((await api("POST",path+"/expenses",expense)).status,200);
  const start={action:"start",source:expense.expense_id,day:31};
  assert.equal(await manage({...start,day:32}),422);
  assert.equal(await manage(start,bob),409);
  assert.equal(await manage(start),200);
  assert.equal(await manage(start),409);
  assert.deepEqual((await snapshot(bob)).schedules,[]);
  const [first]=(await snapshot()).schedules;
  assert.equal(first.ready,false);
  const post=(occurrence,expense_id=uuid())=>api("POST",path+"/expenses",{...expense,expense_id,occurrence});
  assert.equal((await post(first)).status,409);
  const due=async month=>{
    await query("UPDATE recurring_expenses SET next_month=$1 WHERE source_id=$2",[month,start.source]);
    return (await snapshot()).schedules[0];
  };
  assert.equal((await due("2096-02-01")).date,"2096-02-29");
  assert.equal((await due("2097-02-01")).date,"2097-02-28");
  await query("UPDATE recurring_expenses SET day_of_month=1 WHERE source_id=$1",[start.source]);
  const feb=await due("2020-02-01");
  assert.ok(feb.date.endsWith("-01") && !feb.date.startsWith("2020-"));
  assert.equal(await manage({...feb,action:"skip"},bob),409);
  assert.equal(await manage({...feb,action:"skip"}),200);
  assert.equal((await snapshot()).bills.length,1);
  const occurrence=await due("2021-02-01");
  assert.equal(occurrence.ready,true);
  const ids=[uuid(),uuid()];
  const attempts=await Promise.all(ids.map(id=>post(occurrence,id)));
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,409]);
  assert.equal((await post(occurrence,ids[attempts.findIndex(r=>r.status===200)])).status,200);
  const result=await snapshot();
  assert.equal(result.bills.length,2);
  assert.equal(result.balances.nets[alice],90000);
  assert.equal(result.schedules[0].ready,false);
  assert.equal(await manage({...result.schedules[0],action:"stop"}),200);
  assert.deepEqual((await snapshot()).schedules,[]);
  assert.equal((await snapshot()).bills.length,2);
});

await test("Snapshot versions are isolated, idempotent and revoked on deletion",async()=>{
  const ledger=(await api("POST","/rooms/create",{name:"Sync room"},tokens.get(alice))).body.ledger;
  const path="/rooms/"+ledger.id;
  const snapshot=(user,version="")=>api("GET",path+"/snapshot",null,tokens.get(user),{"X-Ledger-Version":version});
  const version=result=>result.headers.get("X-Ledger-Version");
  const initial=version(await snapshot(alice));
  assert.ok(initial);
  assert.equal((await snapshot(alice,initial)).status,204);
  assert.equal((await snapshot(bob,initial)).status,403);
  await api("POST","/rooms/join",{invite_code:ledger.invite_code},tokens.get(bob));
  const joined=await snapshot(alice,initial);
  assert.equal(joined.status,200);
  assert.equal(joined.body.members.length,2);
  const before=await snapshot(bob,version(joined));
  assert.equal(before.status,200);
  const data={expense_id:uuid(),paid_by:alice,amount_paise:200,participant_ids:[alice,bob]};
  assert.equal((await api("POST",path+"/expenses",data)).status,200);
  const changed=await snapshot(bob,version(before));
  assert.equal(changed.status,200);
  assert.equal(changed.body.bills.length,1);
  assert.equal((await api("POST",path+"/expenses",data)).status,200);
  assert.equal((await snapshot(bob,version(changed))).status,204);
  assert.equal((await api("DELETE",path,null,tokens.get(alice))).status,200);
  assert.equal((await snapshot(bob,version(changed))).status,403);
});

await test("Payer edits, exact history, concurrent retries, membership and settled balances",async()=>{
  const act=(who,method,path,data)=>api(method,path,data,tokens.get(who));
  const ledger=(await act(alice,"POST","/rooms/create",{name:"Corrections"})).body.ledger;
  const root="/rooms/"+ledger.id;
  for(const who of [bob,carol])await act(who,"POST","/rooms/join",{invite_code:ledger.invite_code});
  const id=uuid();
  const path=root+"/expenses/"+id;
  const original={expense_id:id,paid_by:alice,amount_paise:20000,description:"Milk",participant_ids:[alice,bob]};
  assert.equal((await act(alice,"POST",root+"/expenses",original)).status,200);
  const snap=async()=> (await act(bob,"GET",root+"/snapshot")).body;
  const history=async()=> (await act(carol,"GET",path+"/history")).body.edits;
  const first=(await snap()).bills[0];
  const edit=(fields,who=alice)=>act(who,"PATCH",path,fields);
  const change={request_id:uuid(),revision:0,description:"Curd",amount_paise:30000,
    participant_ids:[bob,carol],split_type:"EXACT",
    shares:[{user_id:bob,amount_paise:18000},{user_id:carol,amount_paise:12000}]};
  assert.equal((await edit(change,bob)).status,403);
  assert.equal((await act(dave,"GET",path+"/history")).status,403);
  assert.equal((await edit({...change,participant_ids:[bob,dave],split_type:"EQUAL"})).status,403);
  assert.equal((await edit({...change,amount_paise:20000})).status,422);
  assert.equal((await history()).length,0);
  const results=await Promise.all([edit(change),edit(change)]);
  assert.deepEqual(results.map(x=>x.status),[200,200]);
  assert.equal((await edit({...change,description:"Rice"})).status,409);
  assert.equal((await edit({...change,request_id:uuid()})).status,409);
  const after=await snap();
  assert.equal(after.bills[0].timestamp,first.timestamp);
  assert.equal(after.bills[0].revision,1);
  assert.equal(after.bills[0].payerParticipates,false);
  assert.equal(after.balances.nets[bob],-18000);
  assert.equal(after.balances.nets[carol],-12000);
  const [row]=await history();
  assert.equal(row.previous.description,"Milk");
  assert.equal(row.previous.amount,20000);
  assert.equal(row.replacement.amount,30000);
  assert.equal(row.editor,alice);
  assert.equal((await act(bob,"POST",root+"/settlements",{from_user:bob,to_user:alice,settlement_id:uuid(),amount_paise:15000})).status,200);
  const second={revision:1,request_id:uuid(),description:"Milk",split_type:"EQUAL",amount_paise:20000,participant_ids:[alice,bob]};
  const claims=await query(`INSERT INTO upi_claims(id,room_id,payer,recipient,amount_paise,state,created_at)
    VALUES ($1,$2,$3,$4,3000,'WAITING',$5) RETURNING id`,[uuid(),ledger.id,bob,alice,Date.now()]);
  assert.equal((await edit(second)).body.error,"awaiting_confirmation");
  assert.equal((await history()).length,1);
  assert.equal((await snap()).balances.nets[bob],-3000);
  await query("UPDATE upi_claims SET state='CANCELLED' WHERE id=$1",[claims.rows[0].id]);
  assert.equal((await edit(second)).status,200);
  const settled=await snap();
  assert.equal(settled.balances.nets[bob],5000);
  assert.equal(settled.balances.nets[alice],-5000);
  assert.equal(settled.balances.nets[carol]??0,0);
  assert.equal(settled.settlements.length,1);
  const raced=await Promise.all(["Tea","Coffee"].map(description=>edit({revision:2,request_id:uuid(),description})));
  assert.deepEqual(raced.map(r=>r.status).sort(),[200,409]);
  const edits=await history();
  assert.equal(edits.length,3);
  assert.deepEqual(edits[0].previous,edits[1].replacement);
  assert.deepEqual(edits[0].replacement.shares,edits[0].previous.shares);
  const alerts=await query("SELECT user_id FROM notifications WHERE kind='edited' AND entry_id=$1",[id]);
  assert.equal(alerts.rows.filter(r=>r.user_id===bob).length,3);
  assert.equal(alerts.rows.filter(r=>r.user_id===carol).length,2);
  assert.ok(!alerts.rows.some(r=>r.user_id===alice));
  const weighted={request_id:uuid(),revision:3,description:"Groceries",amount_paise:10100,
    participant_ids:[bob,carol],split_type:"SHARES",shares:[{user_id:bob,weight:1},{user_id:carol,weight:2}]};
  assert.equal((await edit(weighted)).status,200);
  const prior=(await snap()).bills[0];
  assert.equal((await edit({request_id:uuid(),revision:4,description:"Vegetables"})).status,200);
  const renamed=(await snap()).bills[0];
  assert.deepEqual(renamed.shares_paise,prior.shares_paise);
  assert.equal(renamed.splitType,"SHARES");
  assert.equal(renamed.description,"Vegetables");
});

/* ── cleanup ── */
server.close();
await getPool().end();

console.log(`\nintegration tests: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  for (const f of failures) {
    console.error(`\n✗ ${f.name}`);
    console.error(f.err.message);
  }
  process.exit(1);
} else {
  process.exit(0);
}
