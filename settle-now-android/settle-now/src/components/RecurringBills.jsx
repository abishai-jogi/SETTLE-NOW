import { useRef, useState } from "react";
import { appendBill, changeSchedule, schedulesFor } from "../lib/storage.js";
import { formatPaise } from "../lib/money.js";
import { genUuid } from "../lib/uid.js";
import ExpenseSheet from "./ExpenseSheet.jsx";

const label = new Intl.DateTimeFormat("en-IN", { dateStyle:"medium" });
const primary = "min-h-11 rounded-xl bg-charcoal px-4 font-semibold text-champagne disabled:opacity-50";
const field = "mt-1 block h-11 w-full min-w-0 rounded-xl border border-gold/50 bg-ivory px-2 text-base";

export default function RecurringBills({ ledgerId, user, members, bills, sync, refresh }) {
  const [adding,setAdding] = useState(false);
  const [source,setSource] = useState("");
  const [day,setDay] = useState(1);
  const [review,setReview] = useState(null);
  const [confirm,setConfirm] = useState(null);
  const [saving,setSaving] = useState(false);
  const [error,setError] = useState("");
  const busy = useRef(false);
  const items = schedulesFor(ledgerId,user.id);
  if (!items) return null;
  const mine = bills.filter(b => b.payerId === user.id).sort((a,b) => b.timestamp-a.timestamp);
  const scheduled = new Set(items.map(item => item.source));
  const options = mine.filter(b => !scheduled.has(b.id) && b.splitAmongIds.every(id=>members.some(m=>m.id===id)));
  const disabled = saving || sync !== "Synced";

  async function save(action) {
    if (busy.current || disabled) return;
    busy.current = true;
    setSaving(true);
    setError("");
    try {
      await action();
      setSource("");
      setAdding(false);
    } catch (err) {
      setError(err.message === "schedule_changed" ?
        "This schedule changed. Check the latest due date." :
        "Save unconfirmed. Check the ledger before retrying.");
    } finally {
      setReview(null);
      setConfirm(null);
      busy.current = false;
      setSaving(false);
      refresh();
    }
  }

  return <section className="mt-5 border-t border-gold/40 pt-3">
    <div className="flex items-center justify-between">
      <h2 className="font-display text-xl italic">Recurring bills</h2>
      {!!options.length && <button disabled={disabled} className="min-h-11 text-wine"
        onClick={() => {setAdding(!adding); setConfirm(null); setError("");}}>
        {adding ? "Cancel" : "Add monthly"}
      </button>}
    </div>
    <p className="text-sm text-faded">{mine.length ?
      "Only you see your reminders. Review each bill before it enters the ledger." :
      "Record an expense first, then repeat it here each month."}</p>
    {error && <p role="alert" className="mt-2 text-wine">{error}</p>}
    {adding && !!options.length && <form className="mt-3 space-y-3 rounded-xl border border-gold/40 bg-ivory/60 p-3"
      onSubmit={e => { e.preventDefault(); save(() => changeSchedule(ledgerId,{action:"start",source,day})); }}>
      <label className="block">Expense to repeat
        <select className={field} required value={source} onChange={e => setSource(e.target.value)}>
          <option value="">Choose an expense</option>
          {options.map(b => <option key={b.id} value={b.id}>
            {b.description || "Expense"} · {formatPaise(b.amount_paise)} · {label.format(b.timestamp)}
          </option>)}
        </select>
      </label>
      <label className="block">Day of the month (IST)
        <select className={field} value={day} onChange={e => setDay(Number(e.target.value))}>
          {Array.from({length:31},(_,i) => <option key={i}>{i+1}</option>)}
        </select>
      </label>
      <p className="text-sm italic text-faded">Starts after the original bill’s month. Shorter months use the last day. Missed months won’t be charged.</p>
      <button className={primary} disabled={disabled || !source}>Schedule monthly</button>
    </form>}
    {items.map(item => {
      const bill = mine.find(b => b.id===item.source);
      if (!bill) return null;
      const pending = confirm?.id === item.id && confirm.date === item.date;
      return <article key={item.id} className="mt-3 rounded-xl border border-gold/40 bg-ivory/70 px-3 pt-3 pb-2">
        <div className="flex justify-between gap-2 font-display text-lg">
          <span className="min-w-0 break-words italic">{bill.description || "Expense"}</span>
          <span>{formatPaise(bill.amount_paise)}</span>
        </div>
        <p className="mb-1 text-sm text-faded">{item.ready ? "Due for review" : "Next review"} · {label.format(new Date(item.date+"T12:00:00"))}</p>
        {pending ? <>
          <p className="text-sm">{confirm.action==="skip" ? "Skip this month without recording a bill?" : "Stop future reminders? Past expenses stay in the ledger."}</p>
          <button className="min-h-11 mr-5 text-wine" disabled={disabled}
            onClick={() => save(() => changeSchedule(ledgerId,confirm))}>
            {confirm.action==="skip" ? "Confirm skip" : "Stop repeating"}
          </button>
          <button className="min-h-11" onClick={() => setConfirm(null)}>Cancel</button>
        </> : <div className="flex flex-wrap items-center gap-x-5 text-wine">
          {item.ready && <>
            <button className={primary} disabled={disabled} onClick={() => setReview({bill,item})}>Review bill</button>
            <button className="min-h-11" disabled={disabled} onClick={() => setConfirm({...item,action:"skip"})}>Skip</button>
          </>}
          <button className="min-h-11" disabled={disabled} onClick={() => setConfirm({...item,action:"stop"})}>Stop</button>
        </div>}
      </article>;
    })}
    {review && <ExpenseSheet original={review.bill} recurring user={user} members={members} bills={bills}
      saving={saving} sync={sync} onClose={() => {if (!saving) setReview(null);}}
      onSend={spec => save(() => appendBill({
        ...spec, ledgerId, payerId:user.id, id:genUuid(),
        occurrence:{id:review.item.id,date:review.item.date}
      }))}/>}
  </section>;
}
