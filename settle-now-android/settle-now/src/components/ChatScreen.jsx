import { useEffect, useMemo, useRef, useState } from "react";
import { dayKey, dayLabel } from "../lib/format.js";
import { formatPaise } from "../lib/money.js";
import { deriveBalances } from "../lib/ledger.js";
import { buildSettlementView } from "../lib/settlementsView.js";
import {
  claimsFor,
  appendBill,
  appendSettlement,
  cachedBalances,
  loadSettlements,
} from "../lib/storage.js";
import { genUuid } from "../lib/uid.js";
import MessageBubble from "./MessageBubble.jsx";
import SettlementBadge from "./SettlementBadge.jsx";
import SettlementOverlay from "./SettlementOverlay.jsx";
import ExpenseSheet from "./ExpenseSheet.jsx";
import NumpadIcon from "./NumpadIcon.jsx";

import Footer from "./Footer.jsx";

function DayDivider({ ts }) {
  return (
    <div className="flex items-center gap-4 py-4">
      <div className="gold-hairline flex-1" />
      <span className="text-[10px] uppercase tracking-[0.3em] text-faded">
        {dayLabel(ts)}
      </span>
      <div className="gold-hairline flex-1" />
    </div>
  );
}

const SPLIT_LABEL = {
  EQUAL: null,
  EXACT: "exact split",
  PERCENT: "percent split",
  SHARES: "weighted split",
};

const payerLabel = (bill, payerParticipates) => {
  if (payerParticipates) return SPLIT_LABEL[bill.splitType || "EQUAL"];
  return SPLIT_LABEL[bill.splitType || "EQUAL"]
    ? `${SPLIT_LABEL[bill.splitType || "EQUAL"]} · payer excluded`
    : "payer not splitting";
};

/* ── Main ChatScreen ─────────────────────────────────────────────────── */
export default function ChatScreen({ user, members, ledger, bills, sync, onRefreshBills, onBack, onLogout, onMonthlyTotals, onMonthlyHistory }) {
  const [showSettlement, setShowSettlement] = useState(false);
  const [showExpenseSheet, setShowExpenseSheet] = useState(false);
  const claims=claimsFor(ledger.id,user.id);
  const settlements = loadSettlements(ledger.id);
  const entries = [...bills,...settlements].sort((a,b)=>a.timestamp-b.timestamp || a.id.localeCompare(b.id));
  const serverBalances = cachedBalances(ledger.id);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const busy = useRef(false);
  const endRef = useRef(null);

  // ── Server-authoritative status, with an honest offline fallback. ──
  // serverBalances.nets / statuses / flags / pairwise come from
  // GET /balances (integer paise) and are adopted verbatim. If the server is
  // unreachable we derive the SAME shape locally from cached bills, so the
  // screen never claims "fully settled" just because a request failed.
  const derivation = useMemo(
    () => serverBalances ?? deriveBalances(bills, members, settlements),
    [serverBalances, bills, members, settlements]
  );
  const view = buildSettlementView(user.id, derivation);
  const net = view.netPaise; // integer paise
  const balance = net / 100; // display boundary only
  const status = view.status;
  const partiallySettled = view.partiallySettled;

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "end" });
  }, [entries.length]);

  useEffect(() => {
    if (sync !== "Synced") return;
    const link = new URLSearchParams(location.search);
    if (link.get("room") !== ledger.id) return;
    if (claims.some(c=>c.id===link.get("entry"))) setShowSettlement(true);
    const target = document.getElementById("entry-"+link.get("entry"));
    history.replaceState(null,"","/");
    target?.scrollIntoView({block:"center", behavior:"instant"});
    target?.classList.add("entry-focus");
  },[sync,ledger.id]);

  async function save(action) {
    if (busy.current || sync !== "Synced") return;
    busy.current = true;
    setSaving(true);
    setError("");
    try {
      await action();
      setShowExpenseSheet(false);
      return true;
    } catch {
      setError("Save unconfirmed. Check the refreshed balance before retrying.");
      return false;
    } finally {
      onRefreshBills();
      busy.current = false;
      setSaving(false);
    }
  }

  const recordSettlement = ({ to, amountPaise }) => save(() =>
    appendSettlement({ ledgerId: ledger.id, fromUserId: user.id, toUserId: to, amountPaise, status: "COMPLETED" })
  );
  const send = spec => save(() => appendBill({
    id: genUuid(), ledgerId: ledger.id, payerId: user.id, timestamp: Date.now(), ...spec,
  }));

  return (
    <div className="paper flex h-full flex-col overflow-hidden">
      {(saving || error || sync !== "Synced") && (
        <div role="status" className="relative z-[150] bg-charcoal p-2 text-center text-sm text-ivory">
          {saving ? "Saving…" : error || sync}
          {error && <button className="ml-3 underline" onClick={() => setError("")}>Dismiss</button>}
        </div>
      )}


      <header className="sticky top-0 z-30 shadow-md">
        <div className="bg-charcoal text-ivory">
          <div className="mx-auto flex w-full max-w-3xl items-center gap-3 px-4 pb-3 pt-3">
            <button
              type="button"
              onClick={onBack}
              aria-label="Back to ledgers"
              className="rounded-full p-2 text-champagne transition hover:bg-white/10"
            >
              <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 19.5 8.25 12l7.5-7.5" />
              </svg>
            </button>
            <div className="min-w-0 flex-1">
              {/* Tappable ledger name → Monthly Totals */}
              <button
                type="button"
                onClick={onMonthlyTotals}
                title="View monthly totals"
                className="max-w-full truncate text-left font-display text-xl leading-none transition hover:text-champagne"
              >
                {ledger.name}
                <svg className="ml-1.5 inline h-3.5 w-3.5 text-champagne/60" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <path strokeLinecap="round" strokeLinejoin="round" d="m8.25 4.5 7.5 7.5-7.5 7.5" />
                </svg>
              </button>
              <p className="mt-1 text-[9px] uppercase tracking-[0.35em] text-champagne">
                {members.length} member{members.length !== 1 ? "s" : ""}
                {""} · {""}
                <span className="font-mono tracking-wider">{ledger.offlineOnly ? "Device only" : ledger.inviteCode}</span>
              </p>
            </div>
          </div>
          <div className="border-t border-white/10">
            <div className="mx-auto flex w-full max-w-3xl items-center justify-between gap-3 px-4 py-2.5">
              <span className="truncate text-[10px] uppercase tracking-[0.25em] text-ivory/60">
                Signed in as {user.name}
              </span>
              {/* Balance banner — server-derived, integer paise underneath */}
              {sync === "Loading" || sync === "Refreshing" ? <span>Checking balance…</span> : balance > 0 ? (
                <span className="rounded-full border border-sage/50 bg-sage/10 px-4 py-1.5 whitespace-nowrap text-sm tabular-nums text-[#bfe9bf]">
                  You get back {formatPaise(net)}
                </span>
              ) : balance < 0 ? (
                <span className="rounded-full border border-wine/50 bg-wine/10 px-4 py-1.5 whitespace-nowrap text-sm tabular-nums text-[#ffbdb5]">
                  You owe {formatPaise(-net)}
                </span>
              ) : (
                <span className="rounded-full border border-gold/50 bg-gold/10 px-4 py-1.5 text-sm text-gold">
                  {view.isSettled ? "Perfectly settled" : "Net zero · check payments"}
                </span>
              )}
            </div>
          </div>
        </div>
      </header>

      {sync === "Synced" && (
        <div className="relative z-20 mx-auto h-0 w-full max-w-3xl shrink-0">
          {claims.length>0 && <button onClick={()=>setShowSettlement(true)} className="absolute right-3 top-2 rounded-full border border-gold/60 bg-ivory px-3 text-sm text-wine shadow-sm">{claims.some(item=>item.recipient===user.id)?"Review payment":"Awaiting confirmation"}</button>}
          <SettlementBadge
            status={status}
            partiallySettled={partiallySettled}
            onClick={() => setShowSettlement(true)}
          />
        </div>
      )}

      {/* Scrollable chat area */}
      <main className="mx-auto w-full max-w-3xl flex-1 overflow-y-auto px-4 pb-24 pt-11">
        {entries.length === 0 ? (
          <div className="flex flex-col items-center py-16 text-center">
            <p className="font-display text-2xl text-charcoal/70">An empty ledger.</p>
            <div className="gold-hairline my-4 w-32" />
            <p className="max-w-xs text-sm italic leading-relaxed text-faded">
              {sync === "Synced" ? "Tap the numpad to record a payment and choose how to split it." : "No saved payments to display."}
            </p>
          </div>
        ) : (
          entries.map((b, i) => {
            const prev = entries[i - 1];
            const newDay = !prev || dayKey(prev.timestamp) !== dayKey(b.timestamp);
            if (b.fromUserId) {
              const name = id => id===user.id ? "You" : members.find(m=>m.id===id)?.name || "Member";
              return <div key={b.id} id={"entry-"+b.id}>
                {newDay && <DayDivider ts={b.timestamp}/>}
                <div className="mx-auto my-3 w-fit max-w-full break-words rounded-2xl border border-sage/30 bg-ivory px-4 py-2 text-center text-sage">
                  <p className="font-semibold">{name(b.fromUserId)} → {name(b.toUserId)} · {formatPaise(b.amount_paise)}</p>
                  <p className="text-sm italic">{b.status==="VOID"?"Voided":b.status==="PENDING"?"Pending":"Payment recorded"} · {new Date(b.timestamp).toLocaleTimeString([], {hour:"numeric",minute:"2-digit"})}</p>
                </div>
              </div>;
            }
            const payer = members.find((m) => m.id === b.payerId);
            if (!payer) return null;
            const participates = b.payerParticipates ?? b.payer_participates ?? true;
            return (
              <div key={b.id} id={"entry-"+b.id}>
                {newDay && <DayDivider ts={b.timestamp} />}
                <MessageBubble
                  bill={b}
                  person={payer}
                  mine={b.payerId === user.id}
                  splitLabel={payerLabel(b, participates)}
                />
              </div>
            );
          })
        )}
        <div ref={endRef} />
        <Footer />
      </main>

      {/* Floating Numpad Icon (bottom-right) */}
      {sync === "Synced" && <NumpadIcon onClick={() => setShowExpenseSheet(true)} accentHex={user.color} />}

      {/* Settlement Overlay — every owe and owed in one list */}
      {showSettlement && (
        <SettlementOverlay
          room={ledger.id}
          claims={claims}
          refresh={onRefreshBills}
          user={user}
          members={members}
          balances={derivation}
          sync={sync}
          onClose={() => setShowSettlement(false)}
          onRecordSettlement={recordSettlement}
        />
      )}

      {/* Add-expense bottom sheet with split modes */}
      {showExpenseSheet && (
        <ExpenseSheet
          user={user}
          members={members}
          saving={saving}
          sync={sync}
          onSend={send}
          onClose={() => { if (!saving) setShowExpenseSheet(false); }}
        />
      )}
    </div>
  );
}
