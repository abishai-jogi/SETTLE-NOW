import {outstandingPaise,hasClaim} from "../lib/outstanding.js";
import {openClaims} from "./upi.js";
import expenseEdits,{recentDeletes} from "./expenseEdits.js";
import {roomSettings,activeMembers} from "./roomSettings.js";
import recurring, {advance, schedules} from "./recurring.js";
import { replay, recordRoomChange, afterCommit } from "../delivery.js";
import { Router } from "express";
import { query, withTransaction, getPool, schemaName } from "../db.js";
import { allocate } from "../lib/splitEngine.js";
import { toPaise } from "../lib/money.js";
import crypto from "node:crypto";


const router = Router();
router.use(expenseEdits);
router.use(recurring);

function isUUID(str) {
    return typeof str === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str);
}

const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

function generateInviteCode(length = 6) {
  let code = "";
  for (let i = 0; i < length; i++) {
    code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  }
  return code;
}

router.patch("/rooms/:id/settings",roomSettings(generateInviteCode));

// ── CREATE a new ledger (room) ────────────────────────────────────────
router.post("/rooms/create", async (req, res) => {
  const { name } = req.body ?? {};
  if (typeof name !== "string" || !name.trim() || name.length > 100) return res.status(400).json({ error: "invalid_name" });
  const { id: dbUserId, name: creator_name, color: userColor } = req.user;
  try {
    const now = Date.now();
    const ledgerId = crypto.randomUUID();
    const inviteCode = generateInviteCode();

    const schema = schemaName();
    // A single statement keeps room creation and creator membership atomic.
    await getPool().query(
      `WITH created AS (
        INSERT INTO ${schema}.rooms (id, name, invite_code, created_by, created_at, updated_at, is_deleted)
        VALUES ($1,$2,$3,$4,$5,$5,FALSE) RETURNING id, created_by, created_at
      )
      INSERT INTO ${schema}.room_members (room_id,user_id,joined_at,is_deleted)
      SELECT id,created_by,created_at,FALSE FROM created`,
      [ledgerId, name.trim(), inviteCode, dbUserId, now]
    );

    res.json({
      ledger: {
        id: ledgerId,
        name: name.trim(),
        invite_code: inviteCode,
        created_by: dbUserId,
        created_at: now,
        member_ids: [dbUserId],
      },
      members: [{ id: dbUserId, name: creator_name ?? '', color: userColor }],
      db_user_id: dbUserId,
    });
  } catch (err) {
    console.error("[rooms/create]", err.code);
    res.status(500).json({ error: "internal" });
  }
});

// ── JOIN an existing ledger by invite code ─────────────────────────────
router.post("/rooms/join", async (req, res) => {
    const code = String(req.body?.invite_code ?? "").trim().toUpperCase();
    const dbUserId = req.user.id;
    try {
        const room = await withTransaction(async client => {
            const result = await client.query(
                "SELECT id,name,invite_code,created_at,created_by FROM rooms WHERE invite_code=$1 AND NOT is_deleted FOR UPDATE", [code]
            );
            if (!result.rowCount) return null;
            const id = result.rows[0].id;
            const members = await client.query("SELECT user_id FROM room_members WHERE room_id=$1 AND NOT is_deleted", [id]);
            if (!members.rows.some(row => row.user_id === dbUserId)) {
                if (members.rowCount >= 10) return "full";
                await client.query("INSERT INTO room_members(room_id,user_id,joined_at) VALUES ($1,$2,$3) ON CONFLICT(room_id,user_id) DO UPDATE SET is_deleted=false", [id,dbUserId,Date.now()]);
                await recordRoomChange(client,id,dbUserId,"joined",members.rows.map(m=>m.user_id));
                result.joined=true;
            }
            return result;
        });
        if (!room) return res.status(404).json({ error: "room_not_found" });
        if (room === "full") return res.status(409).json({ error: "room_full" });
        if (room.joined) afterCommit();
        const roomId = room.rows[0].id;

        // Fetch all current members with their colors
        const members = await query(
            `SELECT u.id, u.name, u.color FROM users u
             JOIN room_members rm ON rm.user_id = u.id
             WHERE rm.room_id = $1 AND rm.is_deleted = FALSE
             ORDER BY rm.joined_at ASC`,
            [roomId]
        );

        res.json({
            ledger: {
                id: room.rows[0].id,
                name: room.rows[0].name,
                invite_code: room.rows[0].invite_code,
                created_at: room.rows[0].created_at,
                created_by: room.rows[0].created_by,
                member_ids: members.rows.map((m) => m.id),
            },
            members: members.rows,
            db_user_id: dbUserId,
        });
    } catch (err) {
        console.error("[rooms/join]", err.code);
        res.status(500).json({ error: "internal" });
    }
});

// ── GET a ledger by ID — returns current members (for sync/refresh) ──
async function details(id, query, user) {
    const room = await query(
      `SELECT id, name, invite_code, created_by, created_at FROM rooms
       WHERE id=$1 AND NOT is_deleted AND EXISTS
        (SELECT 1 FROM room_members WHERE room_id=$1 AND user_id=$2 AND NOT is_deleted)`,
      [id,user]
    );
    if (!room.rows.length) {
      return null;
    }
    const roomId = room.rows[0].id;
    const {rows}=await query(`SELECT u.id,u.name,u.color,m.is_deleted AS former
      FROM room_members m JOIN users u ON u.id=m.user_id
      WHERE m.room_id=$1 AND (NOT m.is_deleted OR EXISTS (
        SELECT 1 FROM expenses e LEFT JOIN expense_participants p ON p.expense_id=e.id
        WHERE e.room_id=$1 AND NOT e.is_deleted AND (e.paid_by=u.id OR p.user_id=u.id)
        UNION ALL SELECT 1 FROM settlements s WHERE s.room_id=$1 AND NOT s.is_deleted AND u.id IN (s.from_user,s.to_user)
      )) ORDER BY m.joined_at ASC`,[roomId]);
    const members=rows.filter(m=>!m.former).map(({id,name,color})=>({id,name,color}));
    return ({
      former:rows.filter(m=>m.former),
      ledger: {
        id: room.rows[0].id,
        name: room.rows[0].name,
        invite_code: room.rows[0].invite_code,
        created_by: room.rows[0].created_by,
        created_at: room.rows[0].created_at,
      },
      members,
      member_ids: members.map(m => m.id),
      whole_rupee_splits: true,
    });
}
router.get("/rooms/:id", readRoom(details));

// ── GET a ledger by invite code (read-only lookup) ─────────────────────
router.get("/rooms/lookup/:code", async (req, res) => {
  const code = String(req.params.code).trim().toUpperCase();
  try {
    const room = await query(
      "SELECT id, name, invite_code FROM rooms WHERE invite_code = $1 AND is_deleted = FALSE LIMIT 1",
      [code]
    );
    if (!room.rows.length) {
      return res.status(404).json({ error: "room_not_found" });
    }
    res.json({ ledger: room.rows[0] });
  } catch (err) {
    console.error("[rooms/lookup]", err.code);
    res.status(500).json({ error: "internal" });
  }
});

// ── GET expenses for a room ──────────────────────────────────────────
// Returns split metadata (split_type, payer_participates) and the RESOLVED
// per-user shares so clients never re-derive them.
async function expenses(id, query) {
    const expenses = await query(
      `SELECT e.id, e.room_id, e.paid_by, e.amount_cents, e.description, e.revision,
              e.split_type, e.payer_participates, e.created_at, e.updated_at,
              u.name AS payer_name, u.color AS payer_color
       FROM expenses e
       JOIN users u ON u.id = e.paid_by
       WHERE e.room_id = $1 AND e.is_deleted = FALSE
       ORDER BY e.created_at ASC`,
      [id]
    );
    const participantRows = await query(
      `SELECT ep.expense_id, ep.user_id, ep.share_cents
       FROM expense_participants ep
       JOIN expenses e ON e.id = ep.expense_id
       WHERE e.room_id = $1 AND ep.is_deleted = FALSE AND e.is_deleted = FALSE
       ORDER BY ep.user_id ASC`,
      [id]
    );
    const byExpense = new Map();
    for (const p of participantRows.rows) {
      if (!byExpense.has(p.expense_id)) byExpense.set(p.expense_id, []);
      byExpense.get(p.expense_id).push(p);
    }
    const bills = expenses.rows.map((exp) => {
      const parts = byExpense.get(exp.id) || [];
      return {
        id: exp.id,
        revision: exp.revision,
        ledgerId: exp.room_id,
        payerId: exp.paid_by,
        payerName: exp.payer_name,
        payerColor: exp.payer_color,
        // integer paise is canonical on the wire
        amount_paise: Number(exp.amount_cents),
        // rupee float kept only as a legacy display convenience
        amount: Number(exp.amount_cents) / 100,
        timestamp: Number(exp.created_at),
        splitType: exp.split_type || 'EQUAL',
        split_type: exp.split_type || 'EQUAL',
        payerParticipates: exp.payer_participates !== false,
        payer_participates: exp.payer_participates !== false,
        description: exp.description || '',
        splitAmongIds: parts.map((p) => p.user_id),
        split_among: parts.map((p) => p.user_id),
        // resolved integer shares — canonical; clients must not re-derive
        shares_paise: parts.map((p) => ({ user_id: p.user_id, share_paise: Number(p.share_cents) })),
        // legacy rupee shares for old renderers
        shares: parts.map((p) => ({ userId: p.user_id, amount: Number(p.share_cents) / 100 })),
      };
    });
    return ({ bills });
}
router.get("/rooms/:id/expenses", readRoom(expenses));

// ── POST an expense to a room ─────────────────────────────────────────
// Integer paise in. All division is delegated to the shared allocate() —
// this file contains no splitting math of its own. Rejections from allocate()
// answer 422 { error, code, message } and write NOTHING (transactional).
// Legacy `amount` (rupee float) is back-accepted for one release with a
// Deprecation header so in-flight clients keep working.
router.post("/rooms/:id/expenses", async (req, res) => {
  const { id } = req.params;
  const {
    expense_id, paid_by, amount, amount_paise,
    split_among, participant_ids, shares,
    description, split_type, payer_participates,
  } = req.body ?? {};

  if (!isUUID(expense_id) || !paid_by || (description != null && (typeof description !== "string" || description.length>500)) || (shares != null && (!Array.isArray(shares) || shares.some(s=>!s || typeof s!=="object")))) {
    return res.status(400).json({ error: "expense_id and paid_by required" });
  }

  // ── amount resolution: amount_paise (canonical) or legacy amount rupees ──
  let amountPaise;
  let deprecated = false;
  if (amount_paise !== undefined && amount_paise !== null) {
    amountPaise = amount_paise;
    if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0 || amountPaise > 99999999999) {
      return res.status(422).json({ error: "INVALID_AMOUNT", code: "INVALID_AMOUNT", message: "amount_paise must be a non-negative safe integer" });
    }
  } else if (amount !== undefined && amount !== null) {
    amountPaise = toPaise(amount); // handles numbers AND "1250.50" strings
    deprecated = true;
    if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0 || amountPaise > 99999999999) {
      return res.status(422).json({ error: "INVALID_AMOUNT", code: "INVALID_AMOUNT", message: "amount must be a positive rupee number with at most 2 decimals" });
    }
  } else {
    return res.status(400).json({ error: "amount_paise (or legacy amount) required" });
  }

  // ── participants: participant_ids (canonical) or legacy split_among ────
  const participants = participant_ids ?? split_among;
  if (!Array.isArray(participants) || participants.length === 0) {
    return res.status(400).json({ error: "participant_ids (or split_among) required" });
  }

  try {
    const roomCheck = await query(
      "SELECT 1 FROM rooms WHERE id = $1 AND is_deleted = FALSE LIMIT 1",
      [id]
    );
    if (!roomCheck.rows.length) {
      return res.status(404).json({ error: "room_not_found" });
    }
    const dbExpenseId = expense_id;
    const type = typeof split_type === "string" ? split_type.toUpperCase() : "EQUAL";
    // Derive payer participation from the exact set used by the split engine.
    const payerIn = participants.includes(paid_by);

    // ── THE split decision: one call, one implementation ──
    const allocation = allocate({
      amountPaise,
      userIds: participants,
      type,
      shares: Array.isArray(shares)
        ? shares.map((s) => ({
            user_id: s.user_id,
            amount_paise: s.amount_paise,
            percent: s.percent,
            weight: s.weight,
          }))
        : undefined,
    });
    if (!allocation.ok) {
      return res.status(422).json({
        error: allocation.code,
        code: allocation.code,
        message: allocation.message,
      });
    }

    // Transaction: a rejected/failed write must leave no partial rows.
    await withTransaction(async (client) => {
      const lock = await client.query("SELECT id FROM rooms WHERE id=$1 AND NOT is_deleted FOR UPDATE", [id]);
      if (!lock.rowCount) throw Object.assign(new Error(), {code:"closed"});
      if(!await activeMembers(client,id,[paid_by,...participants]))throw Object.assign(new Error(),{code:"closed"});
      const fields = ["expense",id,paid_by,amountPaise,type,description || "",allocation.shares];
      const occurrence = req.body.occurrence;
      if (occurrence !== undefined) fields.push(occurrence?.id, occurrence?.date);
      if (await replay(client, dbExpenseId, fields)) return;
      if (occurrence !== undefined) await advance(client,id,req.user.id,occurrence);
      const now = Date.now();
      await client.query(
        `INSERT INTO expenses (id, room_id, paid_by, amount_cents, description, split_type, payer_participates, created_at, updated_at, is_deleted)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, FALSE)`,
        [dbExpenseId, id, paid_by, amountPaise, description || '', type, payerIn, now]
      );

      for (const s of allocation.shares) {
        await client.query(
          `INSERT INTO expense_participants (expense_id, user_id, share_cents, updated_at, is_deleted)
           VALUES ($1, $2, $3, $4, FALSE)`,
          [dbExpenseId, s.user_id, s.share_paise, now]
        );
      }
      await recordRoomChange(client,id,dbExpenseId,"expense",allocation.shares
        .filter(s => s.share_paise > 0 && s.user_id !== paid_by).map(s => s.user_id));
    });
    afterCommit();

    if (deprecated) res.setHeader("Deprecation", "true");
    if (deprecated) res.setHeader("Sunset", "Sat, 31 Oct 2026 00:00:00 GMT");
    res.json({ ok: true, expense_id: dbExpenseId, client_id: expense_id, split_type: type, shares: allocation.shares });
  } catch (err) {
    if (err.code==="schedule_changed") return res.status(409).json({error:err.code});
    if (["closed","duplicate","23505","balance_changed"].includes(err.code))
      return res.status(409).json({error:err.code==="balance_changed" ? err.code : "entry_conflict"});
    console.error("[ledger]",err.code);
    res.status(500).json({ error: "internal" });
  }
});

// ── DELETE a ledger (soft delete, creator/admin only) ────────────────────
router.delete("/rooms/:id", async (req, res) => {
  const { id } = req.params;
  const user_id = req.user.id;
  if (!user_id) {
    return res.status(400).json({ error: "user_id required" });
  }
  try {
    const room = await query(
      "SELECT id, created_by FROM rooms WHERE id = $1 AND is_deleted = FALSE LIMIT 1",
      [id]
    );
    if (!room.rows.length) {
      return res.status(404).json({ error: "room_not_found" });
    }
    // Enforce creator-only on the backend
    if (room.rows[0].created_by !== user_id) {
      return res.status(403).json({ error: "only the ledger creator can delete it" });
    }
    const now = Date.now();
    await withTransaction(async client => {
      const deleted=await client.query(
        "UPDATE rooms SET is_deleted = TRUE, updated_at = $2 WHERE id = $1 AND created_by=$3 AND NOT is_deleted",
        [id, now,user_id]
      );
      if(!deleted.rowCount)throw Object.assign(new Error(),{code:"creator_changed"});
      // Soft-delete ALL room content so every device's next sync reflects the deletion
      await client.query(
        "UPDATE expenses SET is_deleted = TRUE, updated_at = $2 WHERE room_id = $1 AND is_deleted = FALSE",
        [id, now]
      );
      await client.query(
        `UPDATE expense_participants ep SET is_deleted = TRUE, updated_at = $2
         FROM expenses e WHERE ep.expense_id = e.id AND e.room_id = $1 AND ep.is_deleted = FALSE`,
        [id, now]
      );
      await client.query(
        "UPDATE settlements SET is_deleted = TRUE, updated_at = $2 WHERE room_id = $1 AND is_deleted = FALSE",
        [id, now]
      );
      await client.query(
        "UPDATE room_members SET is_deleted = TRUE WHERE room_id = $1 AND is_deleted = FALSE",
        [id]
      );
    });
    res.json({ ok: true });
  } catch (err) {
    if(err.code==="creator_changed")return res.status(403).json({error:"owner_only"});
    console.error("[rooms/delete]", err.code);
    res.status(500).json({ error: "internal" });
  }
});

// ── GET balances for a room — THE server-authoritative derivation ─────
// Integer paise end to end. One query; nets always sum to exactly 0.
// Note: `nets` (legacy alias `balances`, rupees) is still returned so the
// pre-existing delete-warning client keeps working.
async function balances(id, query) {
    // ONE balance-derivation query: payer credited the full amount,
    // each participant debited their resolved share.
    const ledgerRows = await query(
      `
      -- expense legs (positive = the room paid this member)
      SELECT e.paid_by AS user_id, e.amount_cents::bigint AS paise, 'expense' AS leg
      FROM expenses e
      WHERE e.room_id = $1 AND e.is_deleted = FALSE
      UNION ALL
      SELECT ep.user_id, -ep.share_cents::bigint AS paise, 'share' AS leg
      FROM expenses e
      JOIN expense_participants ep ON ep.expense_id = e.id
      WHERE e.room_id = $1 AND e.is_deleted = FALSE AND ep.is_deleted = FALSE
      UNION ALL
      -- settlement legs: PENDING and COMPLETED reduce the outstanding balance;
      -- VOID is excluded from all balance maths.
      SELECT s.from_user, s.amount_cents::bigint AS paise, 'settle' AS leg
      FROM settlements s
      WHERE s.room_id = $1 AND s.is_deleted = FALSE AND s.status IN ('PENDING','COMPLETED')
      UNION ALL
      SELECT s.to_user, -s.amount_cents::bigint AS paise, 'settle' AS leg
      FROM settlements s
      WHERE s.room_id = $1 AND s.is_deleted = FALSE AND s.status IN ('PENDING','COMPLETED')
      `,
      [id]
    );

    const settlementsRows = await query(
      `SELECT s.from_user, s.to_user, s.amount_cents, s.status
       FROM settlements s
       WHERE s.room_id = $1 AND s.is_deleted = FALSE AND s.status IN ('PENDING','COMPLETED')`,
      [id]
    );

    // ── nets (integer paise, + = owed money) ──
    const nets = {};
    for (const r of ledgerRows.rows) {
      nets[r.user_id] = (nets[r.user_id] || 0) + Number(r.paise);
    }

    // ── pairwise: owed[a→b] = Σ share of a in expenses paid by b
    //            settled[a→b] = Σ settlements a paid to b (PENDING+COMPLETED)
    //            outstanding = owed - settled (0 when b "owes" a instead)
    const owedPair = {};   // key "a|b": a owes b
    const settledPair = {};
    const bump = (map, a, b, v) => {
      const k = `${a}|${b}`;
      map[k] = (map[k] || 0) + v;
    };

    const expenseRows = await query(
      `SELECT e.paid_by, ep.user_id, ep.share_cents
       FROM expenses e
       JOIN expense_participants ep ON ep.expense_id = e.id
       WHERE e.room_id = $1 AND e.is_deleted = FALSE AND ep.is_deleted = FALSE`,
      [id]
    );
    for (const r of expenseRows.rows) {
      if (r.paid_by === r.user_id) continue; // payer's own share — not a pair debt
      bump(owedPair, r.user_id, r.paid_by, Number(r.share_cents));
    }
    for (const s of settlementsRows.rows) {
      bump(settledPair, s.from_user, s.to_user, Number(s.amount_cents));
    }

    const membersInvolved = new Set();
    for (const r of ledgerRows.rows) membersInvolved.add(r.user_id);
    for (const k of Object.keys(owedPair)) for (const u of k.split("|")) membersInvolved.add(u);
    for (const k of Object.keys(settledPair)) for (const u of k.split("|")) membersInvolved.add(u);
    const memberList = [...membersInvolved].sort();

    const pairwise = [];
    for (let i = 0; i < memberList.length; i++) {
      for (let j = i + 1; j < memberList.length; j++) {
        const a = memberList[i];
        const b = memberList[j];
        const ab = owedPair[`${a}|${b}`] || 0; // a owes b (from b's expenses)
        const ba = owedPair[`${b}|${a}`] || 0; // b owes a
        const settledAB = settledPair[`${a}|${b}`] || 0;
        const settledBA = settledPair[`${b}|${a}`] || 0;
        // net direction after netting mutual debts and mutual settlements
        const owedNet = ab - ba;
        const settledNet = settledAB - settledBA;
        const direction = owedNet - settledNet; // >0 → a owes b net
        pairwise.push({
          a,
          b,
          owed_a_to_b_paise: Math.max(direction, 0),
          owed_b_to_a_paise: Math.max(-direction, 0),
          settled_ab_paise: settledNet >= 0 ? settledNet : 0,
          outstanding_a_to_b_paise: Math.max(direction, 0),
        });
      }
    }

    // ── pending settlements per member → partially_settled flag ──
    const pendingRows = await query(
      `SELECT from_user, to_user FROM settlements
       WHERE room_id = $1 AND is_deleted = FALSE AND status = 'PENDING'`,
      [id]
    );
    const pendingMembers = new Set();
    for (const s of pendingRows.rows) {
      pendingMembers.add(s.from_user);
      pendingMembers.add(s.to_user);
    }

    // ── statuses + flags per member ──
    const statuses = {};
    const flags = {};
    for (const [userId, net] of Object.entries(nets)) {
      statuses[userId] = net < 0 ? "owes" : net > 0 ? "owed" : "settled";
      flags[userId] = { partially_settled: net !== 0 && pendingMembers.has(userId) };
    }

    // ── suggestions: deterministic greedy simplification (same rule as client) ──
    const debtors = [];
    const creditors = [];
    for (const [userId, net] of Object.entries(nets)) {
      if (net < 0) debtors.push({ id: userId, amount: -net });
      else if (net > 0) creditors.push({ id: userId, amount: net });
    }
    debtors.sort((x, y) => y.amount - x.amount || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
    creditors.sort((x, y) => y.amount - x.amount || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
    const suggestions = [];
    let di = 0, ci = 0;
    while (di < debtors.length && ci < creditors.length) {
      const pay = Math.min(debtors[di].amount, creditors[ci].amount);
      if (pay > 0) suggestions.push({ from: debtors[di].id, to: creditors[ci].id, amount_paise: pay });
      debtors[di].amount -= pay;
      creditors[ci].amount -= pay;
      if (debtors[di].amount === 0) di++;
      if (creditors[ci].amount === 0) ci++;
    }

    // ── summary ──
    const totalRow = await query(
      `SELECT COALESCE(SUM(amount_cents), 0)::bigint AS total, COUNT(*)::int AS n
       FROM expenses WHERE room_id = $1 AND is_deleted = FALSE`,
      [id]
    );
    const summary = {
      total_paise: Number(totalRow.rows[0]?.total ?? 0),
      expense_count: Number(totalRow.rows[0]?.n ?? 0),
      settled_count: 0,
      pending_count: pendingRows.rows.length,
    };
    const completedCount = await query(
      `SELECT COUNT(*)::int AS n FROM settlements
       WHERE room_id = $1 AND is_deleted = FALSE AND status = 'COMPLETED'`,
      [id]
    );
    summary.settled_count = Number(completedCount.rows[0]?.n ?? 0);

    // Legacy alias: rupee floats for the old delete-warning client.
    const legacyBalances = {};
    for (const [userId, paise] of Object.entries(nets)) {
      legacyBalances[userId] = paise / 100;
    }

    return ({
      summary,
      nets,
      statuses,
      flags,
      pairwise,
      suggestions,
      balances: legacyBalances, // legacy: rupee floats, do not compute from
    });
}
router.get("/rooms/:id/balances", readRoom(balances));

// ── DELETE (clear) all expenses in a room ──────────────────────────────
async function payments(id, query) {
    const rows = await query(
      `SELECT id, room_id, from_user, to_user, amount_cents, status, method, note, settled_at, created_by, created_at
       FROM settlements
       WHERE room_id = $1 AND is_deleted = FALSE
       ORDER BY created_at ASC`,
      [id]
    );
    return ({
      settlements: rows.rows.map((r) => ({
        id: r.id,
        fromUserId: r.from_user,
        toUserId: r.to_user,
        // integer paise is canonical
        amount_paise: Number(r.amount_cents),
        // legacy rupee amount for old renderers
        amount: Number(r.amount_cents) / 100,
        status: r.status || 'COMPLETED',
        method: r.method || 'OTHER',
        note: r.note || '',
        settledAt: r.settled_at ? Number(r.settled_at) : null,
        createdBy: r.created_by || null,
        timestamp: Number(r.created_at),
      })),
    });
}
router.get("/rooms/:id/settlements", readRoom(payments));

// POST a settlement — from_user paid to_user the given amount.
// status PENDING = payment initiated, still counts against the balance;
// COMPLETED (default) = confirmed, clears the debt.
router.post("/rooms/:id/settlements", async (req, res) => {
  const { id } = req.params;
  const {
    settlement_id, from_user, to_user, amount, amount_paise,
    status, method, note, created_by,
  } = req.body ?? {};

  let amountPaise;
  let deprecated = false;
  if (amount_paise !== undefined && amount_paise !== null) {
    amountPaise = amount_paise;
  } else if (amount !== undefined && amount !== null) {
    amountPaise = toPaise(amount);
    deprecated = true;
  } else {
    amountPaise = NaN;
  }
  if (!isUUID(settlement_id) || (note != null && (typeof note !== "string" || note.length>500)) || !from_user || !to_user || !Number.isSafeInteger(amountPaise) || amountPaise <= 0 || amountPaise > 99999999999) {
    return res.status(400).json({ error: "from_user, to_user and positive amount_paise required" });
  }

  const VALID_STATUS = new Set(["PENDING", "COMPLETED"]);
  const VALID_METHOD = new Set(["CASH", "OTHER"]);
  const st = typeof status === "string" ? status.toUpperCase() : "COMPLETED";
  const me = typeof method === "string" ? method.toUpperCase() : "OTHER";
  if (!VALID_STATUS.has(st)) {
    return res.status(422).json({ error: "INVALID_STATUS", code: "INVALID_STATUS", message: "status must be PENDING or COMPLETED on create" });
  }
  if (!VALID_METHOD.has(me)) {
    return res.status(422).json({ error: "INVALID_METHOD", code: "INVALID_METHOD", message: "Use claims for UPI or select CASH or OTHER" });
  }

  try {
    const room = await query(
      "SELECT id FROM rooms WHERE id = $1 AND is_deleted = FALSE LIMIT 1",
      [id]
    );
    if (!room.rows.length) {
      return res.status(404).json({ error: "room_not_found" });
    }
    const dbId = settlement_id;
    const saved = await withTransaction(async client => {
      // Serialize concurrent payments for this room before reading the remaining debt.
      const lock = await client.query("SELECT id FROM rooms WHERE id=$1 AND NOT is_deleted FOR UPDATE", [id]);
      if (!lock.rowCount) return false;
      if(!await activeMembers(client,id,[from_user,to_user]))return false;
      if (await replay(client,dbId,["payment",id,from_user,to_user,amountPaise,st,me,note || ""])) return true;
      const now = Date.now();
      if (await hasClaim(client,id,from_user,to_user)) throw Object.assign(new Error(),{code:"balance_changed"});
      const remaining = await outstandingPaise(client,id,from_user,to_user) - amountPaise;
      if (remaining < 0) throw Object.assign(new Error(), {code:"balance_changed"});
      await client.query(
        `INSERT INTO settlements (id, room_id, from_user, to_user, amount_cents, status, method, note, settled_at, created_by, created_at, updated_at, is_deleted)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,FALSE)`,
        [dbId, id, from_user, to_user, amountPaise, st, me, note || "", st === "COMPLETED" ? now : null, created_by, now]
      );
      await recordRoomChange(client,id,dbId,st === "PENDING" ? "payment" : remaining ? "partial" : "cleared",
        st === "PENDING" ? [to_user] : [from_user,to_user]);
      return true;
    });
    if (saved) afterCommit();
    if (!saved) return res.status(409).json({ error: "balance_changed" });
    if (deprecated) res.setHeader("Deprecation", "true");
    res.json({ ok: true, settlement_id: dbId, status: st, method: me });
  } catch (err) {
    if (["closed","duplicate","23505","balance_changed"].includes(err.code))
      return res.status(409).json({error:err.code==="balance_changed" ? err.code : "entry_conflict"});
    console.error("[ledger]",err.code);
    res.status(500).json({ error: "internal" });
  }
});

// Lifecycle changes and new payments take the same room lock.
async function transition(req,res,next) {
  const {id,sid}=req.params;
  const status=req.method==="DELETE" ? "VOID" : String(req.body?.status || "").toUpperCase();
  if (!isUUID(sid) || !["COMPLETED","VOID","PENDING"].includes(status))
    return res.status(422).json({error:"INVALID_STATUS"});
  try {
    const code=await withTransaction(async client=>{
      const lock=await client.query("SELECT id FROM rooms WHERE id=$1 AND NOT is_deleted FOR UPDATE",[id]);
      if (!lock.rowCount) return 404;
      const row=(await client.query(
        "SELECT status,from_user,to_user FROM settlements WHERE room_id=$1 AND id=$2 AND NOT is_deleted",
        [id,sid])).rows[0];
      if (!row) return 404;
      if ((await client.query("SELECT 1 FROM upi_claims WHERE id=$1", [sid])).rowCount) return 403;
      if (row.from_user !== req.user.id) return 403;
      if(!await activeMembers(client,id,[row.from_user,row.to_user]))return 403;
      if (row.status===status) return 200;
      if (row.status==="VOID" || status==="PENDING") return 409;
      await client.query("UPDATE settlements SET status=$2, updated_at=$3, settled_at=CASE WHEN $2='COMPLETED' THEN $3 ELSE settled_at END WHERE id=$1",[sid,status,Date.now()]);
      if (status==="COMPLETED") {
        const due=await outstandingPaise(client,id,row.from_user,row.to_user);
        await recordRoomChange(client,id,sid,due>0?"partial":"cleared",[row.from_user,row.to_user]);
      } else await recordRoomChange(client,id,sid,"voided",[row.to_user]);
      return 200;
    });
    if (code!==200) return res.status(code).json({error:"transition_denied"});
    afterCommit();
    res.json({ok:true,settlement_id:sid,status});
  } catch (err) { next(err); }
}
router.patch("/rooms/:id/settlements/:sid",transition);
router.delete("/rooms/:id/settlements/:sid",transition);

async function snapshot(id, run, user) {
  const room = await details(id, run, user);
  if (!room) return null;
  return { ...room, removedBills:await recentDeletes(run,id,user), schedules:await schedules(run,id,user), claims:await openClaims(run,id,user), ...await expenses(id, run), ...await payments(id, run), balances: await balances(id, run) };
}
function readRoom(load) {
  return async ({params: {id},user}, res, next) => {
    try {
      const result = await withTransaction(async client => {
        await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
        const run = client.query.bind(client);
        if (load !== snapshot && load !== details &&
            !(await run(`SELECT 1 FROM rooms r JOIN room_members m ON m.room_id=r.id
              WHERE r.id=$1 AND NOT r.is_deleted AND m.user_id=$2 AND NOT m.is_deleted`, [id,user.id])).rowCount) return null;
        return load(id, run, user.id);
      });
      if (!result) return res.status(404).json({error:"room_not_found"});
      res.json(result);
    } catch (error) { next(error); }
  };
}
router.get("/rooms/:id/snapshot", readRoom(snapshot));
export default router;
