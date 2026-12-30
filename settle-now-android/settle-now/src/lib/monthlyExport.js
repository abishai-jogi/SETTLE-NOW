import { normalizeBill } from "./ledger.js";
import { localDate } from "./expenseSearch.js";
import { toPaise } from "./money.js";

// Use the same local calendar and timestamps as the chat.
export function groupMonths(bills, payments) {
  const months = new Map();
  for (const entry of [...bills, ...payments.filter(p => p.status === "COMPLETED")]) {
    const key = localDate(entry.timestamp).slice(0, 7);
    if (!months.has(key)) months.set(key, []);
    months.get(key).push(entry);
  }
  return months;
}

function rupees(paise) {
  if (!Number.isSafeInteger(paise) || paise < 0) throw new Error("Invalid amount");
  return Math.floor(paise / 100) + "." + String(paise % 100).padStart(2, "0");
}

function cell(value) {
  // Keep user text literal in spreadsheet apps, including after leading spaces.
  let text = String(value).replace(/[\x00-\x1f]/g, " ");
  if (/^\s*[=+@\-＝＋＠－]/u.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

export function monthlyCsv(entries, members) {
  const names = new Map(members.map(m => [m.id, m.name]));
  const name = id => names.get(id) || "Former member";
  const rows = [["Date", "Time", "Type", "Paid by", "Paid to", "Item", "Expense INR", "Payment INR",
    ...members.map(m => "Share INR - " + m.name)]];
  for (const entry of [...entries].sort((a,b) => a.timestamp - b.timestamp)) {
    const stamp = [localDate(entry.timestamp), new Date(entry.timestamp).toTimeString().slice(0,8)];
    if (entry.fromUserId) {
      rows.push([...stamp, "Payment", name(entry.fromUserId), name(entry.toUserId), "", "",
        rupees(entry.amount_paise ?? toPaise(entry.amount)), ...members.map(() => "")]);
      continue;
    }
    const bill = normalizeBill(entry);
    if (!bill) throw new Error("Invalid expense");
    const shares = new Map(bill.shares_paise.map(s => [s.user_id, s.share_paise]));
    const amounts = members.map(m => shares.get(m.id) ?? 0);
    if (amounts.reduce((a,b) => a + b, 0) !== bill.amount_paise) throw new Error("Incomplete split");
    rows.push([...stamp, "Expense", name(bill.payerId), "", bill.description || "",
      rupees(bill.amount_paise), "", ...amounts.map(rupees)]);
  }
  return "\uFEFF" + rows.map(row => row.map(cell).join(",")).join("\r\n") + "\r\n";
}
