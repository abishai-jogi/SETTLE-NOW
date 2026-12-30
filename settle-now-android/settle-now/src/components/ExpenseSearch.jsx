import { useEffect, useRef, useState } from "react";
import { searchExpenses } from "../lib/expenseSearch.js";
import { formatPaise } from "../lib/money.js";

const field = "block mt-1 w-full min-w-0 rounded-xl border border-gold/60 bg-ivory px-3 h-11 text-base text-charcoal outline-wine";
const stamp = new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short" });

export default function ExpenseSearch({ bills, members, onClose }) {
  const dialog = useRef(null);
  const input = useRef(null);
  const [query, setQuery] = useState("");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState("");
  const { invalid, results } = searchExpenses(bills, members, { query, amount, date });

  useEffect(() => {
    dialog.current.showModal();
    input.current.focus();
  }, []);

  return <dialog ref={dialog} aria-label="Search expenses" onClose={e => onClose(e.currentTarget.returnValue)}
    className="paper m-auto max-h-[85dvh] w-[94vw] max-w-md overflow-y-auto rounded-2xl border border-gold/50 bg-ivory px-4 pb-3 text-charcoal shadow-xl backdrop:bg-charcoal/50">
    <header className="flex items-center justify-between pt-3">
      <h2 className="font-display text-2xl italic">Search expenses</h2>
      <button className="min-h-11 text-wine" onClick={() => dialog.current.close()}>Close</button>
    </header>
    <input ref={input} className={field} type="search" placeholder="Item or payer" aria-label="Item or payer"
      autoComplete="off" value={query} onChange={e => setQuery(e.target.value)} />
    <div className="mt-3 grid grid-cols-[2fr_3fr] gap-2 text-sm text-faded">
      <label className="min-w-0">Amount (₹)
        <input className={field} inputMode="decimal" placeholder="Any" aria-invalid={invalid}
          value={amount} onChange={e => setAmount(e.target.value)} />
      </label>
      <label className="min-w-0">Date
        <input className={field} type="date" value={date} onChange={e => setDate(e.target.value)} />
      </label>
    </div>
    <div className="flex min-h-12 items-center justify-between gap-2 border-b border-gold/50">
      <span role="status" className="text-sm italic">{invalid ? "Use rupees with up to two decimal places." :
        results.length ? results.length + (results.length === 1 ? " expense" : " expenses") :
        bills.length ? "No matching expenses" : "No expenses yet"}</span>
      {(query || amount || date) && <button className="min-h-11 shrink-0 text-wine" onClick={() => {
        setQuery(""); setAmount(""); setDate(""); input.current.focus();
      }}>Clear all</button>}
    </div>
    <ul className="divide-y divide-gold/30">
      {results.map(({ bill, item, payer, paise }) => <li key={bill.id}>
        <button className="flex w-full items-center justify-between gap-2 py-3 text-left active:bg-gold/10"
          onClick={() => dialog.current.close(bill.id)}>
          <span className="min-w-0 break-words">
            <span className="block font-display text-lg italic">{item}</span>
            <span className="block text-sm">{payer} · {stamp.format(bill.timestamp)}</span>
          </span>
          <span className="text-right font-semibold tabular-nums text-wine">{formatPaise(paise)}
            {bill.revision > 0 && <span className="block text-xs font-normal italic text-faded">Edited</span>}
          </span>
        </button>
      </li>)}
    </ul>
  </dialog>;
}
