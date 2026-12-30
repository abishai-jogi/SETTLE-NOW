import { genUuid } from "./uid.js";
import { toPaise } from "./money.js";

// A fresh deployment can start with empty storage without deleting older device archives.
const namespace = import.meta.env?.VITE_STORAGE_NAMESPACE;
const cachePrefix = namespace ? `settle-now.${namespace}.` : "settle-now.";
const MEMBERS_KEY = cachePrefix + "members.v3";
export const BILLS_KEY = cachePrefix + "bills.v3";
const USER_KEY = cachePrefix + "user.v2";
const LEDGERS_KEY = cachePrefix + "ledgers.v1";
const SETTLEMENTS_KEY = cachePrefix + "settlements.v1";

// API base — priority:
// 1. VITE_API_BASE env var set at build time (used for the Vercel production build)
// 2. Same-origin on localhost (Vite dev server proxies /api → localhost:4000)
// 3. Same-origin anywhere else (only works if the backend is hosted at the same domain)
const API_BASE = (() => {
  const envBase = typeof import.meta !== "undefined" && import.meta.env ? import.meta.env.VITE_API_BASE : null;
  if (envBase) return envBase.replace(/\/$/, "");
  const loc = typeof window !== "undefined" ? window.location : null;
  if (!loc) return "";
  return `${loc.protocol}//${loc.host}`;
})();

const TOKEN = cachePrefix + "session";
// Persist only a display hint. The credential stays in an HttpOnly cookie.
const REMEMBERED = cachePrefix + "browser-session";
export function rememberedUser() {
  try {
    const hint = JSON.parse(localStorage.getItem(REMEMBERED));
    return hint?.expiresAt > Date.now() ? hint.id : null;
  } catch { return null; }
}
export const signedIn = () => Boolean(sessionStorage.getItem(TOKEN) || rememberedUser());

export function watchAccountChange(handler) {
  const listener = event => {
    if (event.key === REMEMBERED || event.key === null) {
      sessionStorage.removeItem(TOKEN);
      clearUser();
      handler();
    }
  };
  window.addEventListener("storage", listener);
  return () => window.removeEventListener("storage", listener);
}

async function request(url, options = {}) {
  const auth = url === API_BASE+"/api/auth/login" || url === API_BASE+"/api/auth/signup";
  const token = !auth && sessionStorage.getItem(TOKEN);
  const marker = localStorage.getItem(REMEMBERED);
  const headers = new Headers(options.headers);
  if (token) headers.set("Authorization", "Bearer " + token);
  else {
    headers.set("X-Settle-Client","pwa");
    if (!auth) headers.set("X-Settle-User", loadSavedUser() || rememberedUser() || "");
  }
  const timeout=AbortSignal.timeout(12000);
  const signal=options.signal && AbortSignal.any ? AbortSignal.any([options.signal,timeout]) : timeout;
  const response = await fetch(url, { ...options, headers, credentials:"same-origin", signal });
  if (!auth && response.status === 401 && marker === localStorage.getItem(REMEMBERED)
      && token === sessionStorage.getItem(TOKEN)) {
    sessionStorage.removeItem(TOKEN);
    localStorage.removeItem(REMEMBERED);
    clearUser();
    window.dispatchEvent(new Event("session-ended"));
  }
  return response;
}

export async function restoreAccount() {
  const id = rememberedUser();
  if (!id) return null;
  // A restored tab may still have a bearer token from before the upgrade.
  sessionStorage.removeItem(TOKEN);
  const response = await request(API_BASE + "/api/auth/session");
  if (response.status === 401) return null;
  if (!response.ok) throw new Error("Session check unavailable");
  const {user} = await response.json();
  if (user?.id !== id || rememberedUser() !== id) return null;
  upsertMembers([user]);
  return user;
}

// Keep UPI addresses out of localStorage, room snapshots and analytics.
export async function paymentApi(path,method="GET",body) {
  const response=await request(API_BASE+"/api"+path,{
    method,cache:"no-store",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)
  });
  const data=await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}
let currentClaims;
export function schedulesFor(room,user) {
  return currentClaims?.room===room && currentClaims.user===user ? currentClaims.schedules : undefined;
}
export function changeSchedule(room,body) {
  return paymentApi("/rooms/"+encodeURIComponent(room)+"/recurring","POST",body);
}
export function claimsFor(room,user) {
  return currentClaims?.room===room && currentClaims.user===user ? currentClaims.items : [];
}
export function undoFor(room,user) {
  return currentClaims?.room===room && currentClaims.user===user ? currentClaims.undo : [];
}

export async function notifications(action="",body) {
  const response=await request(API_BASE+"/api/notifications"+action,body ? {
    method:action==="/preferences"?"PUT":"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify(body)
  } : {});
  if(!response.ok) throw new Error("Inbox unavailable");
  if(!action) return response.json();
}

export async function pushSettings(action, subscription) {
  const response = await request(API_BASE + "/api/push/" + action, {
    method:"POST", headers:{"Content-Type":"application/json"},
    body:JSON.stringify(subscription || {})
  });
  if (!response.ok) throw Object.assign(new Error("Push unavailable"),{status:response.status});
  return action === "status" ? response.json() : null;
}

export async function recoverAccount(path, fields) {
  const response=await request(API_BASE+"/api/"+path,{
    method:"POST", cache:"no-store", headers:{"Content-Type":"application/json"},
    body:JSON.stringify(fields)
  });
  if(response.status===429) throw new Error("slow_down");
  if(response.status===400) throw new Error("invalid");
  if(!response.ok) throw new Error("unavailable");
  return (await response.json()).recoveryCode;
}

export async function account(mode, name, password) {
  const response = await request(API_BASE + "/api/auth/" + mode, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, password })
  });
  if (response.status === 409 || response.status === 401) return null;
  if (!response.ok) throw new Error("Sign-in unavailable");
  const { user, expiresAt, recoveryCode } = await response.json();
  if (!user?.id || !Number.isFinite(expiresAt)) throw new Error("Invalid account response");
  upsertMembers([user]);
  sessionStorage.removeItem(TOKEN);
  localStorage.setItem(REMEMBERED, JSON.stringify({id:user.id,expiresAt}));
  saveUser(user.id);
  return mode==="signup" ? {user,recoveryCode} : user;
}

export function logout() {
  if (signedIn()) request(API_BASE + "/api/auth/logout", { method: "POST", keepalive:true }).catch(() => {});
  sessionStorage.removeItem(TOKEN);
  localStorage.removeItem(REMEMBERED);
  clearUser();
}

// ── Legacy bill migration (runs once per device) ─────────────────────
// v4-and-earlier bills hold rupee floats and are always EQUAL across
// splitAmongIds. Convert to the canonical integer-paise shape, persist the
// converted value (idempotent), without uploading private data.
function migrateLegacyBills() {
  try {
    const arr = JSON.parse(localStorage.getItem(BILLS_KEY));
    if (!Array.isArray(arr)) return;
    let changed = false;
    for (const b of arr) {
      if (b && typeof b.amount_paise !== "number") {
        const paise = toPaise(b.amount ?? 0);
        if (!Number.isSafeInteger(paise)) continue;
        b.amount_paise = paise;
        b.splitType = b.splitType || "EQUAL";
        b.payerParticipates = b.payerParticipates ?? true;
        changed = true;
      }
    }
    if (changed) localStorage.setItem(BILLS_KEY, JSON.stringify(arr));
  } catch { /* corrupt cache — next poll heals it */ }
}

const balancesCacheKey = (ledgerId) => `${cachePrefix}balances.${ledgerId}`;

// Run the one-time legacy-bill conversion at module load.
migrateLegacyBills();

// ── Members ────────────────────────────────────────────────────────────

const validMember = (m) =>
  Boolean(
    m &&
      typeof m.id === "string" &&
      typeof m.name === "string" &&
      typeof m.color === "string" &&
      typeof m.passwordHash === "string" &&
      typeof m.salt === "string"
  );

export function loadMembers() {
  try {
    const arr = JSON.parse(localStorage.getItem(MEMBERS_KEY));
    return Array.isArray(arr) ? arr.filter(validMember) : [];
  } catch {
    return [];
  }
}

export const saveMembers = (members) =>
  localStorage.setItem(MEMBERS_KEY, JSON.stringify(members));

/**
 * True if this member record is an account created ON THIS DEVICE (has
 * credentials). Members pulled from the server (friends who joined from
 * other devices) are stored as stubs without credentials and are NOT local
 * accounts — they must never appear on the sign-in screen.
 * Also migrates pre-flag data: any member with a password hash was by
 * definition created locally.
 */
export const isLocalAccount = (m) =>
  Boolean(m && (m.isLocalAccount === true || (m.passwordHash || "").length > 0));

// ── Bills (ledger-scoped) ─────────────────────────────────────────────

export function loadBills(ledgerId) {
  try {
    const arr = JSON.parse(localStorage.getItem(BILLS_KEY));
    if (!Array.isArray(arr)) return [];
    return arr.filter((b) => {
      if (!b || typeof b.payerId !== "string" || b.ledgerId !== ledgerId) return false;
      // Coerce types — server may return strings from PostgreSQL
      if (typeof b.amount === "string") b.amount = Number(b.amount);
      if (typeof b.timestamp === "string") b.timestamp = Number(b.timestamp);
      // Canonical amount is amount_paise (migrated bills + server bills carry it)
      if (typeof b.amount_paise !== "number" && typeof b.amount === "number") {
        b.amount_paise = toPaise(b.amount);
      }
      return typeof b.timestamp === "number" &&
        Number.isSafeInteger(b.amount_paise) && b.amount_paise >= 0;
    });
  } catch {
    return [];
  }
}

export const saveBills = (bills) =>
  localStorage.setItem(BILLS_KEY, JSON.stringify(bills));

/** POST a bill to the backend for cross-device sync (integer paise wire format). */
export async function appendBill(bill) {
  const amount_paise = typeof bill.amount_paise === "number" ? bill.amount_paise : toPaise(bill.amount ?? 0);
  if (!Number.isSafeInteger(amount_paise) || amount_paise <= 0) {
    throw new Error('Invalid amount');
  }
  const payload = {
    expense_id: bill.id,
    occurrence: bill.occurrence,
    paid_by: bill.payerId,
    amount_paise,
    split_among: bill.splitAmongIds || [],
    description: bill.description || '',
    split_type: bill.splitType || 'EQUAL',
    payer_participates: bill.payerParticipates !== false,
  };
  // Non-EQUAL modes carry explicit shares — send them so the server stores
  // exactly what the user saw (it re-validates through the same engine).
  if ((bill.splitType || 'EQUAL') !== 'EQUAL' && Array.isArray(bill.shares)) {
    payload.shares = bill.shares.map((s) => ({
      user_id: s.userId ?? s.user_id,
      amount_paise: s.amount_paise,
      percent: s.percent,
      weight: s.weight,
    }));
    payload.participant_ids = payload.split_among;
  }
  // Older servers split in paise. Send the reviewed amounts explicitly
  // when the legacy algorithm could produce different shares.
  const supportsRupees = loadLedgers().find(l => l.id === bill.ledgerId)?.wholeRupees;
  if (!supportsRupees && bill.resolvedShares && (bill.splitType === "SHARES" ||
      (bill.splitType === "EQUAL" && (amount_paise / 100) % payload.split_among.length !== 0))) {
    payload.split_type = "EXACT";
    payload.shares = bill.resolvedShares.map(({user_id, share_paise}) => ({ user_id, amount_paise: share_paise }));
  }
  return record(bill.ledgerId,"expenses","expense_id",payload);
}

// Retain the same request ID across timeouts and reloads until the server confirms the write.
export function editBill(bill,spec) {
  const fields={request_id:genUuid(),revision:bill.revision,description:spec.description};
  if(!spec.purposeOnly){
    fields.amount_paise=spec.amount_paise;
    fields.split_type=spec.splitType;
    fields.participant_ids=spec.splitAmongIds;
    fields.shares=spec.shares?.map(({userId,...share})=>({user_id:userId,...share}));
  }
  return record(bill.ledgerId,"expenses/"+encodeURIComponent(bill.id),"request_id",fields,"PATCH");
}

export async function expenseHistory(bill) {
  const response=await request(API_BASE+"/api/rooms/"+encodeURIComponent(bill.ledgerId)+"/expenses/"+encodeURIComponent(bill.id)+"/history");
  if(!response.ok)throw new Error("History unavailable");
  return response.json();
}

async function record(room,route,field,payload,method="POST") {
  const key = cachePrefix + JSON.stringify([room,route,{...payload,[field]:undefined}]);
  payload[field] = sessionStorage.getItem(key) || payload[field];
  sessionStorage.setItem(key,payload[field]);
  const res = await request(API_BASE + "/api/rooms/" + encodeURIComponent(room) + "/" + route, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const result = await res.json();
  if (!res.ok || !result.ok || result[field] !== payload[field]) throw new Error(result.error || 'Save failed');
  sessionStorage.removeItem(key);
}

/** Fetch all bills for a ledger from the server (cross-device sync). */
export async function fetchBillsFromServer(ledgerId) {
  try {
    const res = await request(`${API_BASE}/api/rooms/${encodeURIComponent(ledgerId)}/expenses`);
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data.bills) ? data.bills : null;
  } catch (err) {
    console.error('[fetchBillsFromServer] failed:', err.message);
    return null;
  }
}

// ── Server-authoritative balances ─────────────────────────────────────
// The server derives nets/pairwise/suggestions/statuses/flags in integer
// paise; the client adopts them verbatim (never recomputed for UI truth).

/**
 * Fetch the full balances derivation for a ledger and cache it locally.
 * Returns the derivation object or null when unavailable.
 */
export async function fetchBalancesFromServer(ledgerId) {
  try {
    const res = await request(`${API_BASE}/api/rooms/${encodeURIComponent(ledgerId)}/balances`);
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || typeof data.nets !== 'object') return null;

    return data;
  } catch (err) {
    console.error('[fetchBalancesFromServer] failed:', err.message);
    return null;
  }
}

/** Last-cached server balances for a ledger (offline fallback), or null. */
export function cachedBalances(ledgerId) {
  try {
    const raw = localStorage.getItem(balancesCacheKey(ledgerId));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/**
 * Adopt the server's derivation into the local balances cache.
 * Returns the adopted object (or the previous cache when server is null).
 */
export function mergeBalancesFromServer(ledgerId, derivation) {
  if (derivation && typeof derivation.nets === 'object') {
    localStorage.setItem(balancesCacheKey(ledgerId), JSON.stringify(derivation));
    return derivation;
  }
  return cachedBalances(ledgerId);
}

export function loadAllBillsLocal() {
  try {
    const arr = JSON.parse(localStorage.getItem(BILLS_KEY));
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}
// Alias for backward compat
const loadAllBills = loadAllBillsLocal;

export function clearBillsForLedger(ledgerId) {
  const all = loadAllBills().filter((b) => b.ledgerId !== ledgerId);
  localStorage.setItem(BILLS_KEY, JSON.stringify(all));
}

/**
 * Remove a deleted ledger from EVERY local cache: ledgers, bills, settlements
 * and any memberships pointing at it. Called when the server reports the
 * ledger no longer exists (the creator deleted it), so it disappears on all
 * devices — not just the one that deleted it.
 */
export function purgeLedgerEverywhere(ledgerId) {
  saveLedgers(loadLedgers().filter((l) => l.id !== ledgerId));
  clearBillsForLedger(ledgerId);
  localStorage.removeItem(balancesCacheKey(ledgerId));
  const allSettlements = loadAllSettlements().filter((s) => s.ledgerId !== ledgerId);
  localStorage.setItem(SETTLEMENTS_KEY, JSON.stringify(allSettlements));
  // Member records themselves stay — they are shared across ledgers
  // (e.g. the same household account on several ledgers).
}

// ── Settlements (recorded debt payments) ─────────────────────────────

function loadAllSettlements() {
  try {
    const arr = JSON.parse(localStorage.getItem(SETTLEMENTS_KEY));
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

/** All recorded settlements for one ledger (local cache). */
export function loadSettlements(ledgerId) {
  return loadAllSettlements().filter((s) => s.ledgerId === ledgerId);
}

/**
 * Record a settlement: `fromUserId` paid `amount` to `toUserId`.
 * amountPaise is canonical (integer paise); amount (rupees) is the legacy path.
 * status: 'COMPLETED' (confirmed, clears the debt) or 'PENDING' (initiated,
 * still counts against the balance until confirmed).
 * Wait for the server to confirm before updating balances.
 */
export function appendSettlement({ ledgerId, fromUserId, toUserId, amountPaise, amount, status = 'COMPLETED', method = 'OTHER', note = '' }) {
  const paise =
    typeof amountPaise === 'number' && Number.isSafeInteger(amountPaise) && amountPaise > 0
      ? amountPaise
      : toPaise(amount ?? 0);
  const settlement = {
    id: genUuid(),
    ledgerId,
    fromUserId,
    toUserId,
    amount_paise: paise,
    amount: paise / 100, // legacy display field
    status,
    method,
    note,
    settledAt: status === 'COMPLETED' ? Date.now() : null,
    timestamp: Date.now(),
  };
  return pushSettlementToServer(settlement);
}

async function pushSettlementToServer(s) {
  return record(s.ledgerId,"settlements","settlement_id",{
      settlement_id: s.id,
      from_user: s.fromUserId,
      to_user: s.toUserId,
      amount_paise: s.amount_paise,
      status: s.status || 'COMPLETED',
      method: s.method || 'OTHER',
      note: s.note || '',
  });
}

// Bills and settlements share storage across rooms. Ignore writes that just
// reorder unrelated rooms, so two tabs cannot keep refreshing each other.
export function roomCacheChanged(id,event) {
  if(event.storageArea!==localStorage)return false;
  if(event.key===balancesCacheKey(id))return true;
  if(![BILLS_KEY,SETTLEMENTS_KEY,LEDGERS_KEY].includes(event.key))return false;
  const field=event.key===LEDGERS_KEY?"id":"ledgerId";
  const relevant=value=>JSON.stringify(JSON.parse(value || "[]").filter(item=>item?.[field]===id));
  try { return relevant(event.oldValue)!==relevant(event.newValue); }
  catch { return true; }
}

export async function syncRoom(id, version, signal) {
  const user=loadSavedUser();
  const response = await request(API_BASE + "/api/rooms/" + encodeURIComponent(id) + "/snapshot", {
    headers:version ? {"X-Ledger-Version":version} : {}, signal
  });
  if(signal.aborted || user!==loadSavedUser())return null;
  if(response.status===403 || response.status===404){
    const {error}=await response.json();
    if(signal.aborted || user!==loadSavedUser() || !["membership_required","room_not_found"].includes(error))return null;
    purgeLedgerEverywhere(id);
    currentClaims=null;
    return {removed:true};
  }
  if(response.status===204 && version)return {version,changed:false};
  if (!response.ok) return null;
  const data = await response.json();
  const { bills, settlements, balances } = data;
  if (signal.aborted || user!==loadSavedUser() || !Array.isArray(bills) || !Array.isArray(settlements) ||
      !balances?.nets || !applyRoom(id, data)) return null;
  const undo=(data.removedBills||[]).map(item=>({...item,until:Date.now()+item.remaining}));
  currentClaims={room:id,user:loadSavedUser(),items:data.claims || [],schedules:data.schedules,undo};
  const payments = settlements.map(item => ({...item, ledgerId:id}));
  const otherBills = loadAllBillsLocal().filter(item => item.ledgerId !== id);
  const otherPayments = loadAllSettlements().filter(item => item.ledgerId !== id);
  saveBills([...otherBills, ...bills]);
  localStorage.setItem(SETTLEMENTS_KEY, JSON.stringify([...otherPayments, ...payments]));
  mergeBalancesFromServer(id, balances);
  return {version:response.headers.get("X-Ledger-Version"),changed:true};
}

// ── Ledgers ────────────────────────────────────────────────────────────

const validLedger = (l) =>
  Boolean(
    l &&
      typeof l.id === "string" &&
      typeof l.name === "string" &&
      typeof l.inviteCode === "string" &&
      Array.isArray(l.memberIds)
  );

export function loadLedgers() {
  try {
    const arr = JSON.parse(localStorage.getItem(LEDGERS_KEY));
    return Array.isArray(arr) ? arr.filter(validLedger) : [];
  } catch {
    return [];
  }
}

export const saveLedgers = (ledgers) =>
  localStorage.setItem(LEDGERS_KEY, JSON.stringify(ledgers));

/**
 * Create a ledger — writes to the backend API (shared across devices)
 * and caches in localStorage for offline access.
 */
export async function createLedger(name) {
  try {
    const res = await request(`${API_BASE}/api/rooms/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: name.trim(),
      }),
    });

    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      console.error("[createLedger] API error:", res.status, body);
      throw new Error(body.error || "Failed to create ledger on server");
    }

    const result = await res.json();
    const srvLedger = result.ledger;

    // Normalize to local schema
    const local = {
      id: srvLedger.id,
      name: srvLedger.name,
      inviteCode: srvLedger.invite_code,
      createdBy: srvLedger.created_by,
      createdAt: srvLedger.created_at,
      memberIds: srvLedger.member_ids,
    };

    // Cache in localStorage
    const ledgers = loadLedgers();
    if (!ledgers.some((l) => l.id === local.id)) {
      ledgers.push(local);
      saveLedgers(ledgers);
    }

    // Upsert all server members into local state (includes creator with server-assigned color)
    if (Array.isArray(result.members)) {
      upsertMembers(result.members);
    }

    return local;
  } catch (err) {
      throw new Error("Could not confirm ledger creation. Check your connection and ledgers before retrying.", { cause: err });
  }
}

/**
 * Join a ledger — queries the backend API (shared across devices)
 * and caches the result in localStorage.
 */
export async function joinLedger(inviteCode) {
  const code = inviteCode.trim().toUpperCase();

  try {
    const res = await request(`${API_BASE}/api/rooms/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        invite_code: code,
      }),
    });

    if (res.status === 404) {
      const body = await res.json().catch(() => ({}));
      return body.error === "room_not_found" ? null : "unreachable";
    }
    if (res.status === 405 || res.status === 501) {
      // Backend routes missing — likely the API is not deployed at this origin
      console.error(`[joinLedger] Backend API not reachable (${res.status}) — is the sync server deployed?`);
      return "unreachable";
    }
    if (res.status === 409) {
      return "full";
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      console.error("[joinLedger] API error:", res.status, body);
      throw new Error(body.error || "Failed to join ledger");
    }

    const result = await res.json();
    const srvLedger = result.ledger;

    // Normalize to local schema
    const local = {
      id: srvLedger.id,
      name: srvLedger.name,
      inviteCode: srvLedger.invite_code,
      createdBy: srvLedger.created_by,
      createdAt: srvLedger.created_at,
      memberIds: srvLedger.member_ids,
    };

    // Cache in localStorage
    const ledgers = loadLedgers();
    const existing = ledgers.findIndex((l) => l.id === local.id);
    if (existing >= 0) {
      ledgers[existing] = local;
    } else {
      ledgers.push(local);
    }
    saveLedgers(ledgers);

    // Upsert all server members into local state
    if (Array.isArray(result.members)) {
      upsertMembers(result.members);
    }

    return local;
  } catch (err) {
    console.error("[joinLedger] API failed:", err.message);

    return "unreachable";
  }
}

export function getLedgerMembers(ledger, allMembers) {
  return allMembers.filter((m) => ledger.memberIds.includes(m.id));
}

/**
 * Refresh a ledger from the backend — fetches current members and updates localStorage.
 * Returns { members, memberIds } on success, null on failure.
 */
export async function refreshLedger(ledgerId) {
  try {
    const res = await request(`${API_BASE}/api/rooms/${encodeURIComponent(ledgerId)}`);
    if (res.status === 404) {
      return null;
    }
    if (!res.ok) return null;
    const data = await res.json();
    return applyRoom(ledgerId, data);
  } catch { return null; }
}

function applyRoom(ledgerId, data) {
  try {
    if (data.ledger?.id !== ledgerId || !Array.isArray(data.member_ids) || !data.member_ids.includes(loadSavedUser())) return null;

    // Update the ledger's member IDs + createdBy (may be missing from older local records)
    const ledgers = loadLedgers();
    const idx = ledgers.findIndex(l => l.id === ledgerId);
    if (idx >= 0) {
      ledgers[idx].memberIds = data.member_ids;
      ledgers[idx].name = data.ledger.name;
      ledgers[idx].inviteCode = data.ledger.invite_code;
      ledgers[idx].former = data.former || [];
      ledgers[idx].wholeRupees = data.whole_rupee_splits === true;
      if (data.ledger && data.ledger.created_by) {
        ledgers[idx].createdBy = data.ledger.created_by;
      }
      saveLedgers(ledgers);
    }

    // Upsert all members into local state
    if (Array.isArray(data.members)) {
      upsertMembers(data.members);
    }

    return { members: data.members, memberIds: data.member_ids };
  } catch (err) {
    console.error('[refreshLedger] Failed:', err.message);
    return null;
  }
}

/**
 * Upsert members from server response into local member list.
 * Creates missing members, updates existing ones (name, color, ID).
 * Handles the case where the server assigned a new UUID for a local member.
 */
export function upsertMembers(serverMembers) {
  if (!Array.isArray(serverMembers) || serverMembers.length === 0) return null;
  const members = loadMembers();
  const byId = new Map(members.map(m => [m.id, m]));
  let changed = false;
  let returnedUserId = null;

  for (const srv of serverMembers) {
    const existingById = byId.get(srv.id);
    if (existingById) {
      // Update name from server, but NEVER overwrite local color —
      // the local color was assigned at signup and is the user's identity.
      if (srv.name && existingById.name !== srv.name) { existingById.name = srv.name; changed = true; }
      // Color intentionally NOT updated from server
      continue;
    }
    // Brand new member — create local record (minimal, just enough to render).
    // No passwordHash → NOT a local account (never shows on the sign-in screen).
    const newMember = {
      id: srv.id,
      name: srv.name || 'Unknown',
      color: srv.color || assignDefaultColor(members.map(m => m.color)),
      salt: '',
      passwordHash: '',
      joinedAt: Date.now(),
    };
    members.push(newMember);
    byId.set(srv.id, newMember);
    changed = true;
  }

  if (changed) saveMembers(members);
  return changed;
}

// Assign a color not already in use from the palette
const COLOR_PALETTE = [
  '#b0413e', '#c0762c', '#c19b2c', '#4a8c52', '#2f8f83',
  '#38699f', '#52589f', '#7b4b94', '#b85c79', '#7a5230',
  '#6f7a2e', '#3a3733',
];
function assignDefaultColor(takenColors) {
  const available = COLOR_PALETTE.filter(c => !takenColors.includes(c));
  if (available.length > 0) return available[Math.floor(Math.random() * available.length)];
  return COLOR_PALETTE[Math.floor(Math.random() * COLOR_PALETTE.length)];
}

export async function reconcileLedgersWithServer(userId, onRooms) {
  if (!signedIn()) return false;
  const res = await request(API_BASE + "/api/me/rooms");
  if (!res.ok) return false;
  const { rooms } = await res.json();
  if (!Array.isArray(rooms) || loadSavedUser() !== userId) return false;
  for (const room of rooms) {
    if (room.deleted === true && !loadLedgers().find(l => l.id === room.id)?.offlineOnly) {
      purgeLedgerEverywhere(room.id);
    }
  }
  const map = new Map(loadLedgers().map(room => [room.id, room]));
  for (const room of rooms) {
    if (room.deleted === false && validLedger(room) && room.memberIds.includes(userId)) map.set(room.id, room);
  }
  saveLedgers([...map.values()]);
  onRooms?.(rooms);
  return true;
}

// ── Delete Ledger (creator only, soft delete) ──────────────────────────

/** Delete a ledger on the server (soft delete). Only the creator can do this. */
export async function deleteLedger(ledgerId, userId) {
  const local = loadLedgers().find(l => l.id === ledgerId);
  if (local?.createdBy !== userId) return { ok: false, error: "Only the creator can delete this ledger." };
  if (!local.offlineOnly) {
    try {
      const res = await request(API_BASE + '/api/rooms/' + encodeURIComponent(ledgerId), {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: userId }),
      });
      if (!res.ok || (await res.json()).ok !== true) throw new Error();
    } catch {
      return { ok: false, error: "Deletion could not be confirmed. Your copy was kept." };
    }
  }
  purgeLedgerEverywhere(ledgerId);
  return { ok: true };
}

/** Fetch net balances for a ledger from the server (for delete warning). */
export async function fetchBalances(ledgerId) {
  try {
    const res = await request(`${API_BASE}/api/rooms/${encodeURIComponent(ledgerId)}/balances`);
    if (!res.ok) return null;
    const data = await res.json();
    // New shape carries `nets` in paise; legacy alias `balances` is rupees.
    return data.balances || data.nets || null;
  } catch (err) {
    console.error('[fetchBalances] failed:', err.message);
    return null;
  }
}

// ── Session ────────────────────────────────────────────────────────────

export function loadSavedUser() {
  const id = sessionStorage.getItem(USER_KEY);
  return typeof id === "string" && id !== "" ? id : null;
}

export const saveUser = (id) => sessionStorage.setItem(USER_KEY, id);

export const clearUser = () => sessionStorage.removeItem(USER_KEY);
