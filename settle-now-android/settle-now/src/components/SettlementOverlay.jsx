import UpiPayment,{paymentError} from "./UpiPayment.jsx";
import {paymentApi} from "../lib/storage.js";
import { useEffect, useRef, useState } from "react";
import { draftMoney } from "../lib/format.js";
import { formatPaise, toPaise } from "../lib/money.js";
import { buildSettlementView } from "../lib/settlementsView.js";
import Numpad from "./Numpad.jsx";

const primary = "w-full rounded-lg bg-sage px-4 py-3 text-base font-semibold text-ivory shadow-sm transition active:scale-[0.98]";
const secondary = "w-full rounded-lg border border-gold/50 bg-ivory px-4 py-3 font-semibold text-charcoal transition active:scale-[0.98]";

function enterDigit(value, key) {
  if (key === "back") return value.slice(0, -1);
  if (key === ".") return value.includes(".") ? value : (value || "0") + ".";
  if (!/^\d$/.test(key)) return value;
  const next = value === "0" ? key : value + key;
  return /^\d{1,14}(\.\d{0,2})?$/.test(next) ? next : value;
}

export default function SettlementOverlay({ room,claims,refresh,user, members, balances, sync, onClose, onRecordSettlement }) {
  const dialog = useRef(null);
  const lock = useRef(false);
  const [issue,setIssue]=useState("");
  const [acting,setActing]=useState(false);
  const waiting=id=>claims.some(c=>c.payer===id || c.recipient===id);
  async function resolve(id,state) {
    if (lock.current) return;
    lock.current=true;
    setActing(true); setIssue("");
    try {
      await paymentApi("/rooms/"+room+"/claims/"+id,"PATCH",{state});
    } catch (error) { setIssue(paymentError(error)); }
    finally { lock.current=false; setActing(false); refresh(); }
  }
  const [step, setStep] = useState("list");
  const [selected, setSelected] = useState(null);
  const [draft, setDraft] = useState("");
  const [paid, setPaid] = useState(0);
  const { iOwe, owedToMe, isSettled } = buildSettlementView(user.id, balances);
  const nameOf = id => members.find(m => m.id === id)?.name || "Unknown";
  const current = iOwe.find(row => row.other === selected?.other);
  const due = current?.amountPaise ?? 0;
  const amount = toPaise(draft || "0");
  const changed = selected && (due !== selected.amountPaise || waiting(selected.other));
  const canPay = amount > 0 && amount < due && sync === "Synced" && !changed;
  const saving = step === "saving";

  useEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => node.close();
  }, []);

  useEffect(() => {
    dialog.current.scrollTop = 0;
    dialog.current.focus({ preventScroll: true });
  }, [step]);

  const back = () => {
    if (step === "partial" && !changed) setStep("choice");
    else {
      setSelected(null);
      setDraft("");
      setStep("list");
    }
  };

  async function record(amountPaise) {
    if (lock.current || !current || changed || sync !== "Synced") return;
    if (step === "partial" ? !canPay : step !== "choice" || amountPaise !== due) return;
    lock.current = true;
    setStep("saving");
    try {
      const ok = await onRecordSettlement({ to: current.other, amountPaise });
      if (ok) {
        setPaid(amountPaise);
        setStep("receipt");
      } else setStep("error");
    } finally {
      lock.current = false;
    }
  }

  return (
    <dialog
      ref={dialog}
      aria-label="Settlement status"
      onCancel={event => { event.preventDefault(); if (!saving) onClose(); }}
      onClick={event => { if (!saving && event.target === dialog.current) onClose(); }}
      className="fixed inset-0 m-auto max-h-[92dvh] w-[calc(100%-2rem)] max-w-sm overflow-y-auto rounded-2xl border border-gold/40 bg-ivory text-charcoal shadow-xl backdrop:bg-charcoal/50 backdrop:backdrop-blur-sm"
    >
      <div className="space-y-4 p-5">
        <div className="flex items-center justify-between gap-2">
          {step === "list" || saving ? (
            <h2 className="font-display text-xl">Settlement status</h2>
          ) : (
            <button type="button" onClick={back} className="py-1 text-wine">
              {step === "partial" && !changed ? "‹ Back" : "‹ All balances"}
            </button>
          )}
          <button type="button" disabled={saving} aria-label="Close settlement" onClick={onClose}
            className="h-9 w-9 rounded-full text-2xl leading-none text-faded hover:bg-charcoal/10">×</button>
        </div>

        {saving ? (
          <p role="status">Saving payment…</p>
        ) : step === "error" ? (
          <p role="alert" className="text-wine">Payment unconfirmed. Check the latest balance before trying again.</p>
        ) : sync !== "Synced" ? (
          <p role="status">{step === "receipt" && "Payment recorded. "}{sync === "Refreshing" ? "Checking the remaining balance…" : "Reconnect to see the latest balance."}</p>
        ) : step === "receipt" ? (
          <div role="status" className="space-y-3 text-center">
            <p className="break-words text-lg">You cleared {formatPaise(paid)} with {nameOf(selected.other)}.</p>
            <div className="rounded-xl border border-gold/30 bg-parchment p-4">
              <p className="text-xs uppercase tracking-widest">{due ? "Still pending" : "Fully settled with " + nameOf(selected.other)}</p>
              <p className="mt-2 font-display text-3xl tabular-nums">{formatPaise(due)}</p>
            </div>
            <button type="button" className={primary} onClick={onClose}>Done</button>
          </div>
        ) : changed ? (
          <p role="alert">This balance changed. Go back to All balances to review it before recording a payment.</p>
        ) : step === "list" ? (
          <>
            {issue && <p role="alert" className="text-wine">{issue}</p>}
            {claims.map(item=>{
              const incoming=item.recipient===user.id;
              return <section key={item.id} className="space-y-2 rounded-xl border border-gold/50 bg-parchment p-3">
                <p className="italic text-wine">Awaiting confirmation</p>
                <p className="break-words font-display text-xl">{incoming?"From "+nameOf(item.payer):"To "+nameOf(item.recipient)} · {formatPaise(item.amountPaise)}</p>
                <p className="text-sm">UPI · Ref {item.id.slice(-8)} · {new Date(item.timestamp).toLocaleString()}</p>
                {incoming ? <>
                  <p className="text-sm italic">Check your bank account for this transfer before confirming.</p>
                  <button disabled={acting} className={primary} onClick={()=>resolve(item.id,"CONFIRMED")}>Confirm receipt</button>
                  <button disabled={acting} className={secondary} onClick={()=>resolve(item.id,"DECLINED")}>Not received</button>
                </> : <button disabled={acting} className={secondary} onClick={()=>resolve(item.id,"CANCELLED")}>Withdraw claim</button>}
              </section>;
            })}
            {isSettled && !claims.length && <p className="rounded-lg bg-sage/10 p-4 text-sage">You're fully settled.</p>}
            {iOwe.length > 0 && (
              <section className="space-y-2">
                <h3 className="text-xs uppercase tracking-widest text-wine">You owe</h3>
                {iOwe.map(row => (
                  <div key={row.other} className="rounded-xl bg-wine/[0.06] p-2">
                  <button disabled={waiting(row.other)} type="button"
                    onClick={() => { setSelected(row); setStep("choice"); }}
                    className="flex w-full items-center gap-2 rounded-lg bg-wine/[0.06] px-3 py-3 text-left">
                    <span className="min-w-0 flex-1 truncate">{nameOf(row.other)}</span>
                    <span className="font-display tabular-nums text-wine">{formatPaise(row.amountPaise)}</span>
                    <span aria-hidden="true">›</span>
                  </button>
                  {!waiting(row.other) && <div className="mt-2 grid grid-cols-2 gap-2">
                    <button className={primary+" px-1"} onClick={()=>{setSelected(row);setStep("upi");}}>Pay via UPI</button>
                    <button className={secondary+" px-1"} onClick={()=>{setSelected(row);setStep("choice");}}>Manual</button>
                  </div>}
                  </div>
                ))}
              </section>
            )}
            {owedToMe.length > 0 && (
              <section className="space-y-2">
                <h3 className="text-xs uppercase tracking-widest text-sage">You're owed</h3>
                {owedToMe.map(row => (
                  <div key={row.other} className="flex items-center gap-2 rounded-lg bg-sage/[0.06] px-3 py-3">
                    <span className="min-w-0 flex-1 truncate">{nameOf(row.other)}</span>
                    <span className="font-display tabular-nums text-sage">{formatPaise(row.amountPaise)}</span>
                  </div>
                ))}
                <p className="text-sm italic text-faded">Only the person who owes can record a payment.</p>
              </section>
            )}
          </>
        ) : (
          <div className="space-y-3">
            <div className="text-center">
              <p className="break-words text-lg">You owe {nameOf(selected.other)}</p>
              <p className="font-display text-3xl tabular-nums text-wine">{formatPaise(due)}</p>
            </div>
            {step === "upi" ? <UpiPayment room={room} recipient={selected.other} due={due} refresh={refresh} back={back} /> : step === "choice" ? (
              <>
                <p className="text-center italic text-faded">Cash or outside payment · records immediately. How much have you paid?</p>
                <button type="button" className={primary} onClick={() => record(due)}>Cleared</button>
                <button type="button" className={secondary} onClick={() => setStep("partial")}>Some cleared</button>
              </>
            ) : (
              <>
                <div className="flex items-center justify-between gap-2 rounded-lg border border-gold/40 p-2">
                  <span className="text-sm">Amount cleared</span>
                  <output className="font-display text-xl">{draftMoney(draft) || "₹0"}</output>
                </div>
                {amount >= due ? (
                  <p role="alert" className="text-sm text-wine">Enter less than {formatPaise(due)}. For the full amount, go back and choose Cleared.</p>
                ) : (
                  <p aria-live="polite" className="text-center text-sm">Pending after payment · {formatPaise(canPay ? due - amount : due)}</p>
                )}
                <Numpad onKey={key => setDraft(value => enterDigit(value, key))}
                  onSend={() => record(amount)} canSend={canPay} accentHex="#4f6f52" label="Confirm payment" />
              </>
            )}
          </div>
        )}
      </div>
    </dialog>
  );
}
