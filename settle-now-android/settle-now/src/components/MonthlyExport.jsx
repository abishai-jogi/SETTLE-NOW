import { useState } from "react";
import { groupMonths, monthlyCsv } from "../lib/monthlyExport.js";
import { loadSettlements } from "../lib/storage.js";

const label = new Intl.DateTimeFormat("en-IN", { month: "long", year: "numeric" });

export default function MonthlyExport({ ledgerId, members, bills, sync }) {
  const [selected, setSelected] = useState("");
  const [failed, setFailed] = useState(false);
  const months = groupMonths(bills, loadSettlements(ledgerId));
  const keys = [...months.keys()].sort().reverse();
  if (!keys.length) return null;
  const month = months.has(selected) ? selected : keys[0];

  function download() {
    setFailed(false);
    try {
      const csv = monthlyCsv(months.get(month), members);
      const link = document.createElement("a");
      link.download = "SettleNow-" + month + ".csv";
      link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
      document.body.appendChild(link);
      try {
        link.click();
      } finally {
        link.remove();
        setTimeout(() => URL.revokeObjectURL(link.href), 60000);
      }
    } catch {
      setFailed(true);
    }
  }

  return <section className="mt-5 border-t border-gold/40 pt-4">
    <h2 className="font-display text-xl italic">Monthly statement</h2>
    <p className="my-2 text-sm text-faded">Expenses, individual shares and completed payments for one calendar month.</p>
    {sync !== "Synced" && <p className="mb-2 text-sm italic text-wine">Using the saved copy on this device.</p>}
    <div className="flex flex-wrap gap-2">
      <select aria-label="Statement month" value={month} onChange={e => { setSelected(e.target.value); setFailed(false); }}
        className="h-11 min-w-0 flex-1 rounded-xl border border-gold/50 bg-ivory px-2 text-base">
        {keys.map(key => <option key={key} value={key}>{label.format(months.get(key)[0].timestamp)}</option>)}
      </select>
      <button onClick={download} className="min-h-11 rounded-xl bg-charcoal px-4 font-semibold text-champagne active:opacity-80">
        Download CSV
      </button>
    </div>
    {failed && <p role="alert" className="mt-2 text-wine">Couldn’t create the statement. Reopen the ledger and try again.</p>}
  </section>;
}
