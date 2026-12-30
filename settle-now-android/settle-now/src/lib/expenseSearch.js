import { toPaise } from "./money.js";

export function localDate(timestamp) {
  const d = new Date(timestamp);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()]
    .map(n => String(n).padStart(2, "0")).join("-");
}

export function searchExpenses(bills, members, { query = "", amount = "", date = "" }) {
  const names = new Map(members.map(member => [member.id, member.name]));
  const words = query.trim().toLowerCase().split(/\s+/);
  const exact = amount.trim() ? toPaise(amount) : null;
  if (Number.isNaN(exact)) return { invalid: true, results: [] };

  const results = [];
  for (const bill of bills) {
    const payer = names.get(bill.payerId);
    if (!payer || bill.fromUserId || (date && localDate(bill.timestamp) !== date)) continue;
    const paise = Number.isSafeInteger(bill.amount_paise) ? bill.amount_paise : toPaise(Number(bill.amount));
    if (exact !== null && exact !== paise) continue;
    const item = bill.description?.trim() || "No item recorded";
    const label = (payer + " " + item).toLowerCase();
    if (words.every(word => label.includes(word))) results.push({ bill, payer, item, paise });
  }
  results.sort((a,b) => b.bill.timestamp - a.bill.timestamp || b.bill.id.localeCompare(a.bill.id));
  return { invalid: false, results };
}
