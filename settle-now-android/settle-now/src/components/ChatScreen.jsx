import { useEffect, useMemo, useRef, useState } from "react";
import { dayKey, dayLabel } from "../lib/format.js";
import { formatPaise } from "../lib/money.js";
import { deriveBalances } from "../lib/ledger.js";
import { buildSettlementView } from "../lib/settlementsView.js";
import {
  claimsFor,
  paymentApi,
  undoFor,
  schedulesFor,
  appendBill,
  editBill,
  appendSettlement,
  cachedBalances,
  loadSettlements,
} from "../lib/storage.js";
import { genUuid } from "../lib/uid.js";
import MessageBubble from "./MessageBubble.jsx";
import SettlementBadge from "./SettlementBadge.jsx";
import SettlementOverlay from "./SettlementOverlay.jsx";
import ExpenseSheet from "./ExpenseSheet.jsx";
import ExpenseHistory from "./ExpenseHistory.jsx";
import ExpenseSearch from "./ExpenseSearch.jsx";
import NumpadIcon from "./NumpadIcon.jsx";

import Footer from "./Footer.jsx";

function revealEntry(id) {
  const target = document.getElementById("entry-" + id);
  if (!target) return;
  target.scrollIntoView({ block: "center", behavior: "instant" });
  target.classList.remove("entry-focus");
  void target.offsetWidth; // Restart the highlight on repeated selections.
  target.classList.add("entry-focus");
}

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
  const [searching, setSearching] = useState(false);
  const [showExpenseSheet, setShowExpenseSheet] = useState(false);
  const [editing,setEditing]=useState(null);
  const [historyBill,setHistoryBill]=useState(null);
  const [deleting,setDeleting]=useState(null);
  const deleteDialog=useRef(null);
  useEffect(()=>{if(deleting)deleteDialog.current.showModal();},[deleting]);
  const everyone = [...members,...(ledger.former||[])];
  const people = new Map(everyone.map(m=>[m.id,m]));
  const removed = undoFor(ledger.id,user.id);
  const [,expireUndo]=useState(0);
  const undo=removed.find(item=>item.until>Date.now());
  useEffect(()=>{
    if(!undo)return;
    const timer=setTimeout(()=>expireUndo(n=>n+1),Math.max(1,undo.until-Date.now()+10));
    return ()=>clearTimeout(timer);
  },[undo]);
  const claims=claimsFor(ledger.id,user.id);
  const due = schedulesFor(ledger.id,user.id)?.filter(item => item.ready).length;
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
    history.replaceState(null,"","/");
    revealEntry(link.get("entry"));
  },[sync,ledger.id]);

  async function save(action) {
    if (busy.current || sync !== "Synced") return;
    busy.current = true;
    setSaving(true);
    setError("");
    try {
      await action();
      setShowExpenseSheet(false);
      setEditing(null);
      return true;
    } catch (err) {
      const message={
        edit_conflict:"This expense changed on another device. Reopen it to see the latest version.",
        stop_schedule:"Stop this recurring bill in Monthly Totals before deleting it.",
        former_member:"This split includes a former member. Their settled balance is protected.",
        undo_expired:"The one-minute undo period has ended.",
        awaiting_confirmation:"A payment is awaiting confirmation. Resolve it before changing this split.",
        unchanged:"No changes to save.",
        invalid_split:"Check the amount and selected shares.",
        payer_only:"Only the original payer can edit this expense."
      }[err.message];
      setError(message || "Save unconfirmed. Check the refreshed balance before retrying.");
      if(err.message==="edit_conflict")setEditing(null);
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
  const send = spec => save(() => editing ? editBill(editing,spec) : appendBill({
    id: genUuid(), ledgerId: ledger.id, payerId: user.id, timestamp: Date.now(), ...spec,
  }));
  function changeVisibility(bill,action) {
    return save(()=>paymentApi("/rooms/"+ledger.id+"/expenses/"+bill.id+"/visibility","PATCH",{revision:bill.revision,action}));
  }

  return (
    <div className="paper flex h-full flex-col overflow-hidden">
      {(saving || error || sync !== "Synced") && (
        <div role="status" className="relative z-[150] bg-charcoal p-2 text-center text-sm text-ivory">
          {saving ? "Saving…" : error || sync}
          {error && <button className="ml-3 underline" onClick={() => setError("")}>Dismiss</button>}
        </div>
      )}


      <header className="z-30 shrink-0 bg-charcoal text-ivory shadow-sm">
        <div className="mx-auto flex h-[60px] max-w-3xl items-center gap-2 pl-1 pr-3">
          <button type="button" aria-label="Back to ledgers" onClick={onBack}
            className="grid size-11 shrink-0 place-items-center rounded-full text-champagne active:bg-white/10">
            <svg className="size-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 19.5 8.25 12l7.5-7.5" />
            </svg>
          </button>
          <button type="button" onClick={onMonthlyTotals} title="View monthly totals"
            className="flex min-h-11 min-w-0 flex-1 flex-col justify-center text-left hover:text-champagne">
            <span className="flex w-full items-center gap-1 font-display text-lg italic leading-6">
              <span className="truncate">{ledger.name}</span>
              <span aria-hidden="true" className="text-sm text-champagne">›</span>
            </span>
            <span className="max-w-full truncate text-[10px] uppercase tracking-wider text-champagne">
              {members.length} member{members.length !== 1 ? "s" : ""} · {" "}
              <span className="font-mono tracking-wider">{ledger.offlineOnly ? "Device only" : ledger.inviteCode}</span>
            </span>
          </button>
          <div className="flex max-w-[45%] flex-col items-end gap-0.5">
            <span className="max-w-full truncate text-xs italic text-ivory/75" aria-label={"Signed in as "+user.name}>{user.name}</span>
            <span className="max-w-full text-right text-sm leading-4 font-semibold tabular-nums">
              {sync === "Loading" || sync === "Refreshing" ? "Updating…" : balance > 0 ? (
                <span className="text-[#bfe9bf]">You get back {formatPaise(net)}</span>
              ) : balance < 0 ? (
                <span className="text-[#ffbdb5]">You owe {formatPaise(-net)}</span>
              ) : (
                <span className="text-champagne">{view.isSettled ? "Perfectly settled" : "Net zero · check payments"}</span>
              )}
            </span>
          </div>
          <button aria-label="Search expenses" aria-haspopup="dialog" onClick={() => setSearching(true)}
            className="grid size-11 shrink-0 place-items-center rounded-full text-champagne active:bg-white/10">
            <svg aria-hidden="true" className="size-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <circle cx="10" cy="10" r="7" /><path d="m15 15 6 6" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      </header>

      {searching && <ExpenseSearch key={ledger.id} bills={bills} members={everyone} onClose={id => {
        setSearching(false);
        if (id) revealEntry(id);
      }} />}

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

      {sync === "Synced" && due > 0 && <button onClick={onMonthlyTotals}
        className="mt-10 min-h-10 bg-ivory text-sm italic text-wine">
        {due} monthly {due === 1 ? "bill" : "bills"} due · Review
      </button>}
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
              const name = id => id===user.id ? "You" : people.get(id)?.name || "Member";
              return <div key={b.id} id={"entry-"+b.id}>
                {newDay && <DayDivider ts={b.timestamp}/>}
                <div className="mx-auto my-3 w-fit max-w-full break-words rounded-2xl border border-sage/30 bg-ivory px-4 py-2 text-center text-sage">
                  <p className="font-semibold">{name(b.fromUserId)} → {name(b.toUserId)} · {formatPaise(b.amount_paise)}</p>
                  <p className="text-sm italic">{b.status==="VOID"?"Voided":b.status==="PENDING"?"Pending":"Payment recorded"} · {new Date(b.timestamp).toLocaleTimeString([], {hour:"numeric",minute:"2-digit"})}</p>
                </div>
              </div>;
            }
            const payer = people.get(b.payerId);
            if (!payer) return null;
            const participates = b.payerParticipates ?? b.payer_participates ?? true;
            return (
              <div key={b.id} id={"entry-"+b.id}>
                {newDay && <DayDivider ts={b.timestamp} />}
                <MessageBubble
                  bill={b}
                  onDelete={b.payerId===user.id && sync==="Synced" ? ()=>setDeleting(b) : null}
                  onHistory={Number.isInteger(b.revision) && !ledger.offlineOnly ? ()=>setHistoryBill(b) : null}
                  onEdit={b.payerId===user.id && sync==="Synced" ? ()=>{setError("");setEditing(b);} : null}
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
      {deleting&&<dialog ref={deleteDialog} aria-label="Delete expense" onClose={()=>setDeleting(null)}
        className="paper m-auto w-[90vw] max-w-sm rounded-2xl border border-gold/50 bg-ivory p-5 text-charcoal shadow-xl backdrop:bg-charcoal/50">
        <h2 className="font-display text-2xl italic">Delete this expense?</h2>
        <div className="my-3 flex justify-between gap-3 border-y border-gold/40 py-3">
          <span className="min-w-0 break-words">{deleting.description||"Expense"}</span>
          <strong>{formatPaise(deleting.amount_paise)}</strong>
        </div>
        <p className="mb-4 text-faded">Balances will update. Recorded payments stay in the ledger. You have one minute to undo.</p>
        <div className="flex justify-between">
          <button className="min-h-11 px-2" onClick={()=>deleteDialog.current.close()}>Cancel</button>
          <button className="min-h-11 rounded-xl bg-wine px-4 text-ivory" disabled={saving||sync!=="Synced"}
            onClick={()=>{deleteDialog.current.close();changeVisibility(deleting,"delete");}}>Delete expense</button>
        </div>
      </dialog>}
      {undo&&sync==="Synced"&&<div role="status" className="fixed bottom-6 left-4 z-40 flex max-w-[calc(100vw-7rem)] items-center gap-3 rounded-xl bg-charcoal px-4 text-ivory shadow-lg">
        <span className="truncate">{undo.description||"Expense"} deleted</span>
        <button disabled={saving} className="min-h-12 text-champagne underline" onClick={()=>changeVisibility(undo,"undo")}>Undo</button>
      </div>}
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
      {historyBill && <ExpenseHistory bill={historyBill} members={everyone} onClose={()=>setHistoryBill(null)}/>}
      {(showExpenseSheet || editing) && (
        <ExpenseSheet
          bills={bills}
          original={editing}
          user={user}
          members={members}
          saving={saving}
          sync={sync}
          onSend={send}
          onClose={() => { if (!saving) {setShowExpenseSheet(false);setEditing(null);} }}
        />
      )}
    </div>
  );
}
