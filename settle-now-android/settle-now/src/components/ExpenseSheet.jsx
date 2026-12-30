import { useEffect, useMemo, useState } from "react";
import { CHIP_AMOUNTS } from "../config/people.js";
import { contrastInk, draftMoney } from "../lib/format.js";
import { toPaise, formatPaise } from "../lib/money.js";
import { allocate } from "../lib/splitEngine.js";
import { defaultValues } from "../lib/splitDefaults.js";
import Avatar from "./Avatar.jsx";
import Numpad from "./Numpad.jsx";

import { suggestions } from "../lib/household.js";

const MODES = [
  { key: "EQUAL", label: "Equal" },
  { key: "EXACT", label: "Exact" },
  { key: "SHARES", label: "Shares" },
];

/**
 * Add-expense bottom sheet.
 *
 * Replaces the old "always split among everyone" hardcode:
 *  - participant picker (toggleable avatars, pre-filled with everyone)
 *  - "I am part of this split" toggle (payer_participates)
 *  - split-mode segmented control: Equal / Exact / Shares
 *  - live per-mode input with validation; EXACT blocks submit until the
 *    remaining-to-allocate figure reaches exactly ₹0 (integer paise)
 *
 * onSend receives a canonical bill:
 * { amount_paise, description, splitType, payerParticipates, splitAmongIds, shares[] }
 */
export default function ExpenseSheet({ user, members, onSend, onClose, saving, sync, original, recurring=false, bills=[] }) {
  const items=useMemo(()=>suggestions(bills),[bills]);
  const [draft, setDraft] = useState(original ? String(original.amount_paise/100) : "");
  const [step, setStep] = useState(recurring ? "split" : original ? "purpose" : "amount");
  const [purpose, setPurpose] = useState(original?.description || "");
  const [reviewedSplit,setReviewedSplit]=useState(false);
  // Historic weighted entries only contain the resolved amounts, not input weights.
  const [mode, setMode] = useState(original && original.splitType!=="EQUAL" ? "EXACT" : "EQUAL");
  const [participantIds, setParticipantIds] = useState(() => original?.splitAmongIds ?? members.map((m) => m.id));
  const payerParticipates = participantIds.includes(user.id);
  // per-participant draft values keyed by user id
  const [exactDrafts, setExactDrafts] = useState(()=>Object.fromEntries(
    (original?.shares_paise||[]).map(s=>[s.user_id,String(s.share_paise/100)])));
  const [weightDrafts, setWeightDrafts] = useState({});
  const [edited, setEdited] = useState({ EXACT: !!original && mode==="EXACT", SHARES: false });

  const memberKey = members.map(m => m.id).join(",");
  const [initialMembers, setInitialMembers] = useState(memberKey);
  useEffect(() => {
    // Keep manual choices intact once the split review has started.
    if (memberKey === initialMembers) return;
    if (!original && step === "amount" && participantIds.join(",") === initialMembers) setParticipantIds(memberKey.split(",").filter(Boolean));
    setInitialMembers(memberKey);
  }, [memberKey, initialMembers, participantIds, step, original]);

  const amountPaise = toPaise(draft || "0");
  const amountValid = Number.isSafeInteger(amountPaise) && amountPaise > 0;

  const toggleParticipant = (id) => {
    setParticipantIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  /** The payer toggle and the participant list are the same decision — keep
   *  them in sync so the two controls can never disagree. */
  const setPayerIn = (joins) => {

    setParticipantIds((prev) =>
      joins
        ? prev.includes(user.id) ? prev : [...prev, user.id]
        : prev.filter((x) => x !== user.id)
    );
  };

  const setModeValue = (id, v) => {
    if (mode === "EXACT") { setExactDrafts((d) => ({ ...d, [id]: v })); setEdited((e) => ({ ...e, EXACT: true })); }
    else { setWeightDrafts((d) => ({ ...d, [id]: v })); setEdited((e) => ({ ...e, SHARES: true })); }
  };

  // Seed defaults whenever the mode, the participants or (for EXACT) the
  // amount change — but never overwrite a number the user typed themselves.
  useEffect(() => {
    if (mode === "EQUAL" || participantIds.length === 0) return;
    const fill = (prev, key) => {
      const values = defaultValues(mode, participantIds, amountPaise);
      const next = {};
      for (const id of participantIds) {
        // untouched field → take the default; user-typed value → keep it
        next[id] = edited[key] ? (prev[id] ?? values[id] ?? "") : (values[id] ?? "");
      }
      return next;
    };
    if (mode === "EXACT") setExactDrafts((p) => fill(p, "EXACT"));
    if (mode === "SHARES") setWeightDrafts((p) => fill(p, "SHARES"));
  }, [mode, participantIds, amountPaise, edited]);

  /** Back to defaults for the active mode. */
  const resetDefaults = () => {
    const values = defaultValues(mode, participantIds, amountPaise);
    if (mode === "EXACT") { setExactDrafts(values); setEdited((e) => ({ ...e, EXACT: false })); }
    if (mode === "SHARES") { setWeightDrafts(values); setEdited((e) => ({ ...e, SHARES: false })); }
  };

  const num = (s) => {
    const v = Number(s);
    return s !== "" && Number.isFinite(v) && v >= 0 ? v : null;
  };

  // shares payload for the current mode, in the engine's shape
  const sharesPayload = useMemo(() => {
    if (mode === "EQUAL") return undefined;
    return participantIds.map((id) => {
      if (mode === "EXACT") return { user_id: id, amount_paise: toPaise(exactDrafts[id] || "0") || 0 };
      return { user_id: id, weight: num(weightDrafts[id]) ?? 0 };
    });
  }, [mode, participantIds, exactDrafts, weightDrafts]);

  // live preview through the SAME engine the server uses
  const preview = useMemo(() => {
    if (!amountValid || participantIds.length === 0) return null;
    return allocate({
      amountPaise,
      userIds: participantIds,
      type: mode,
      shares: sharesPayload,
    });
  }, [amountPaise, participantIds, mode, sharesPayload, amountValid]);

  const remainingPaise = useMemo(() => {
    if (!amountValid || mode !== "EXACT") return null;
    const allocated = participantIds.reduce(
      (s, id) => s + (toPaise(exactDrafts[id] || "0") || 0), 0
    );
    return amountPaise - allocated;
  }, [mode, participantIds, exactDrafts, amountPaise, amountValid]);

  const participantList = participantIds.map((id) => members.find((m) => m.id === id)).filter(Boolean);

  // Before a split is explicitly reviewed, a rename must preserve even older
  // fractional allocations that differ from today's whole-rupee calculation.
  const sameSplit=original && amountPaise===original.amount_paise &&
    preview?.ok && preview.shares.length===original.shares_paise.length &&
    preview.shares.every(s=>original.shares_paise.some(p=>p.user_id===s.user_id && p.share_paise===s.share_paise));
  const purposeOnly=original && (!reviewedSplit || (sameSplit && (mode===original.splitType ||
    (mode==="EXACT" && ["SHARES","PERCENT"].includes(original.splitType)))));
  const unchanged=!recurring && purposeOnly && purpose.trim()===original.description;
  const send = () => {
    if (blocked || !purpose.trim()) return;
    const sharesForServer = mode === "EQUAL"
      ? undefined
      : preview.shares.map((s, i) => ({
          userId: s.user_id,
          ...(mode === "EXACT" ? { amount_paise: s.share_paise } : {}),
          ...(mode === "SHARES" ? { weight: num(weightDrafts[s.user_id]) ?? 0 } : {}),
        }));
    onSend({
      purposeOnly,
      amount_paise: amountPaise,
      description: purpose.trim(),
      splitType: mode,
      payerParticipates,
      splitAmongIds: participantIds,
      shares: sharesForServer,
      resolvedShares: preview.shares,
    });
  };

  const blocked =
    !amountValid ||
    participantIds.length === 0 ||
    !preview?.ok ||
    (mode === "EXACT" && remainingPaise !== 0);

  const perModeInput = (id) => {
    if (mode === "EQUAL") return null;
    if (mode === "EXACT") {
      const value = exactDrafts[id] ?? "";
      return (
        <input
          inputMode="numeric"
          value={value}
          onChange={(e) => {
            const v = e.target.value;
            if (v === "" || /^\d{0,7}$/.test(v)) setModeValue(id, v);
          }}
          placeholder="0"
          className="w-24 rounded-md border border-charcoal/20 bg-ivory px-2 py-1 text-right text-sm tabular-nums text-charcoal outline-none focus:border-gold"
        />
      );
    }
    const value = weightDrafts[id] ?? "";
    return (
      <input
        inputMode="decimal"
        value={value}
        onChange={(e) => {
          const v = e.target.value;
          if (v === "" || /^\d{0,4}(\.\d{0,2})?$/.test(v)) setModeValue(id, v);
        }}
        placeholder="×"
        className="w-16 rounded-md border border-charcoal/20 bg-ivory px-2 py-1 text-right text-sm tabular-nums text-charcoal outline-none focus:border-gold"
      />
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end" onClick={onClose}>
      <div className="absolute inset-0" />
      <div
        className="pop-in relative z-10 max-h-[92dvh] pb-[env(safe-area-inset-bottom)] w-full overflow-y-auto rounded-t-2xl bg-parchment shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex justify-center pt-3">
          <div className="h-1 w-8 rounded-full bg-charcoal/15" />
        </div>

        <div className="mx-auto max-w-3xl space-y-3 px-3 pb-5 pt-2">
          {original && <div className="mx-auto flex max-w-md items-center justify-between gap-3">
            <h2 className="font-display text-xl">{recurring ? "Review monthly bill" : "Edit expense"}</h2>
            <button type="button" className="min-h-10 text-wine" disabled={saving} onClick={onClose}>Cancel</button>
          </div>}
          {original && step==="split" && !["EQUAL","EXACT"].includes(original.splitType) &&
            <p className="text-sm italic text-faded">The original split is shown as exact amounts. Choose Shares to enter new weights.</p>}
          {step === "purpose" ? (
            <form
              className="mx-auto max-w-md space-y-4 px-1 pb-2"
              onSubmit={event => { event.preventDefault(); send(); }}
            >
              <div className="flex items-center justify-between border-b border-gold/40 pb-3">
                {original && <button type="button" disabled={saving} className="py-1 text-wine" onClick={()=>setStep("amount")}>Edit amount</button>}
                <button type="button" className="py-1 text-wine" onClick={() => setStep("split")}>
                  ‹ Edit split
                </button>
                <span className="font-display text-xl tabular-nums">{draftMoney(draft)}</span>
              </div>
              <div>
                <label htmlFor="expense-purpose" className="font-display text-2xl text-charcoal">
                  Paid for
                </label>
                <input
                  id="expense-purpose"
                  required
                  maxLength={original ? 500 : 80}
                  value={purpose}
                  onChange={event => setPurpose(event.target.value)}
                  placeholder="Type an item or choose below"
                  className="mt-2 w-full rounded-lg border border-charcoal/25 bg-ivory px-4 py-3 text-lg text-charcoal outline-none focus:border-gold"
                />
              </div>
              <div className="grid grid-cols-3 gap-2">
                {items.map(item => (
                  <button
                    key={item}
                    type="button"
                    aria-pressed={purpose.trim() === item}
                    onClick={() => setPurpose(item)}
                    title={item}
                    className="truncate rounded-full border border-gold/60 bg-ivory px-2 py-2 text-charcoal transition active:scale-95 aria-pressed:bg-charcoal aria-pressed:text-ivory"
                  >
                    {item}
                  </button>
                ))}
              </div>
              {original && !recurring && !purposeOnly && <p className="rounded-lg border border-gold/40 bg-ivory p-3 text-sm">
                {draftMoney(String(original.amount_paise/100))} → {draftMoney(draft)} · {participantIds.length} in split.
                Balances will update. Past payments stay recorded and may leave a credit.
              </p>}
              <button
                type="submit"
                disabled={saving || sync !== "Synced" || blocked || !purpose.trim() || unchanged}
                className="w-full rounded-lg bg-wine py-3.5 text-xs font-semibold uppercase tracking-[0.2em] text-ivory shadow transition active:scale-[0.99] disabled:opacity-40"
              >
                {saving ? "Saving…" : sync !== "Synced" ? "Waiting for connection" : recurring ? "Record this month" : original ? "Save changes" : "Save expense"}
              </button>
            </form>
          ) : step === "amount" ? (
            <>
              <div className="no-scrollbar flex gap-1.5 overflow-x-auto">
                {CHIP_AMOUNTS.map((amt) => (
                  <button
                    key={amt}
                    type="button"
                    onClick={() => setDraft(String(amt))}
                    className="shrink-0 rounded-full border border-gold/50 bg-ivory px-4 py-1.5 text-sm text-ink shadow-sm transition hover:bg-gold/15 active:scale-95"
                  >
                    ₹{amt}
                  </button>
                ))}
              </div>

              <div className="flex items-center justify-between gap-3 rounded-lg border border-charcoal/20 bg-ivory px-4 py-2 shadow-sm">
                <span className="whitespace-nowrap text-[10px] uppercase tracking-[0.25em] text-faded">
                  {user.name} pays
                </span>
                <input
                  readOnly
                  tabIndex={-1}
                  inputMode="none"
                  value={draftMoney(draft)}
                  placeholder="₹ 0"
                  onMouseDown={(e) => e.preventDefault()}
                  className="w-full min-w-0 bg-transparent text-right font-display text-2xl tabular-nums text-charcoal outline-none placeholder:text-faded/50"
                />
              </div>

              <Numpad
                decimal={false}
                onKey={(k) =>
                  setDraft((d) => {
                    if (k === "back") return d.slice(0, -1);
                    if (!/^\d$/.test(k)) return d;
                    if (d.length >= 7) return d;
                    if (d === "0") return k;
                    return d + k;
                  })
                }
                /* Amount is done → reveal the splitting options, nothing is
                   recorded yet. */
                onSend={() => setStep("split")}
                canSend={amountValid}
                accentHex={user.color}
                label={amountValid ? "Split this" : "Enter amount"}
              />
            </>
          ) : (
            <>
          {/* ── Step 2: who and how ───────────────────────────────────── */}
          <div className="flex items-center justify-between gap-3 rounded-lg border border-charcoal/20 bg-ivory px-4 py-2.5 shadow-sm">
            <button
              type="button"
              onClick={() => setStep("amount")}
              className="flex shrink-0 items-center gap-1 text-faded transition hover:text-charcoal"
              aria-label="Back to amount"
            >
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 19.5 8.25 12l7.5-7.5" />
              </svg>
            </button>
            <span className="min-w-0 flex-1 truncate text-sm text-charcoal">
              {user.name} pays
            </span>
            <span className="font-display text-lg tabular-nums text-charcoal">
              {draftMoney(draft)}
            </span>
          </div>

          {/* Split mode segmented control */}
          <div>
            <p className="mb-1 text-[9px] uppercase tracking-[0.25em] text-faded">Split mode</p>
            <div className="grid grid-cols-3 gap-1 rounded-lg bg-charcoal/5 p-1">
              {MODES.map((m) => (
                <button
                  key={m.key}
                  type="button"
                  onClick={() => setMode(m.key)}
                  className={`rounded-md px-2 py-1.5 text-[10px] font-semibold uppercase tracking-[0.12em] transition ${
                    mode === m.key ? "bg-charcoal text-ivory shadow-sm" : "text-faded hover:text-charcoal"
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          {/* Payer participation toggle */}
          <label className="flex cursor-pointer items-center justify-between rounded-lg border border-gold/40 bg-ivory px-4 py-2.5 shadow-sm">
            <span className="text-xs text-charcoal">
              I am part of this split
              <span className="ml-2 text-[9px] uppercase tracking-[0.2em] text-faded">
                {payerParticipates ? "included" : "payer only"}
              </span>
            </span>
            <input
              type="checkbox"
              checked={payerParticipates}
              onChange={(e) => setPayerIn(e.target.checked)}
              className="h-4 w-4 accent-[#4f6f52]"
            />
          </label>

          {/* Participant picker */}
          <div>
            <div className="mb-1 flex items-baseline justify-between">
              <p className="text-[9px] uppercase tracking-[0.25em] text-faded">
                Split between · {participantIds.length} of {members.length}
              </p>
              <button
                type="button"
                onClick={() =>
                  setParticipantIds(
                    participantIds.length === members.length ? [] : members.map((m) => m.id)
                  )
                }
                className="text-[9px] uppercase tracking-[0.2em] text-gold transition hover:text-wine"
              >
                {participantIds.length === members.length ? "clear all" : "select all"}
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {members.map((m) => {
                const on = participantIds.includes(m.id);
                return (
                  <button
                    key={m.id}
                    type="button"
                    aria-pressed={on}
                    onClick={() => toggleParticipant(m.id)}
                    className={`flex items-center gap-1.5 rounded-full border px-1.5 py-1 pr-3 transition active:scale-95 ${
                      on ? "border-sage/70 bg-sage/10 shadow-sm" : "border-charcoal/15 bg-ivory/60 opacity-50"
                    }`}
                  >
                    <Avatar person={m} size="sm" />
                    <span className="text-sm font-semibold text-charcoal">{m.name}</span>
                    {on && mode === "EQUAL" && preview?.ok && (
                      <span className="text-sm font-semibold tabular-nums text-sage">
                        {formatPaise(preview.shares.find(row => row.user_id === m.id).share_paise)}
                      </span>
                    )}
                    {on && <span className="text-[9px] text-sage">✓</span>}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Per-mode share editor + live preview */}
          {mode !== "EQUAL" && participantList.length > 0 && (
            <div className="rounded-lg border border-charcoal/15 bg-ivory/80 p-3">
              <div className="mb-2 flex items-baseline justify-between">
                <p className="text-[9px] uppercase tracking-[0.25em] text-faded">
                  {mode === "EXACT" ? "Exact amounts" : "Weights"}
                </p>
                <button
                  type="button"
                  onClick={resetDefaults}
                  className="text-[9px] uppercase tracking-[0.2em] text-gold transition hover:text-wine"
                >
                  reset
                </button>
              </div>
              <div className="space-y-1.5">
                {participantList.map((m) => {
                  const row = preview?.ok
                    ? preview.shares.find((s) => s.user_id === m.id)
                    : null;
                  return (
                    <div key={m.id} className="flex items-center gap-2">
                      <Avatar person={m} size="sm" />
                      <span className="min-w-0 flex-1 truncate text-xs text-charcoal">{m.name}</span>
                      {perModeInput(m.id)}
                      {mode !== "EXACT" && row && (
                        <span className="w-20 text-right text-xs tabular-nums text-faded">
                          {formatPaise(row.share_paise)}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
              {mode === "EXACT" && remainingPaise !== null && (
                <p
                  className={`mt-2 text-center text-[10px] font-semibold uppercase tracking-[0.2em] ${
                    remainingPaise === 0 ? "text-sage" : "text-wine"
                  }`}
                >
                  {remainingPaise === 0
                    ? "✓ fully allocated"
                    : `remaining to allocate: ${formatPaise(Math.abs(remainingPaise))}${remainingPaise < 0 ? " over" : ""}`}
                </p>
              )}
              {mode !== "EXACT" && !preview?.ok && preview && (
                <p className="mt-2 text-center text-[10px] text-wine">{preview.message}</p>
              )}
            </div>
          )}

          {blocked && amountValid && (
            <p className="text-center text-[10px] italic text-wine">
              {participantIds.length === 0
                ? "Select at least one participant."
                : !preview?.ok
                  ? preview?.message || "Check the split values."
                  : mode === "EXACT" && remainingPaise !== 0
                    ? "Exact amounts must add up to the total before recording."
                    : ""}
            </p>
          )}

          {/* Review the purpose before saving */}
          <div className="sticky bottom-0 -mx-3 mt-1 border-t border-charcoal/10 bg-parchment/95 px-3 pb-1 pt-3 backdrop-blur-sm">
            <button
              type="button"
              onClick={() => {setReviewedSplit(true);setStep("purpose");}}
              disabled={blocked}
              className="flex w-full items-center justify-center gap-2 rounded-lg py-3.5 text-xs font-semibold uppercase tracking-[0.25em] shadow transition active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-40"
              style={{
                backgroundColor: blocked ? "rgba(115,104,89,0.35)" : user.color,
                color: blocked ? "rgba(246,241,231,0.6)" : contrastInk(user.color),
              }}
            >
              {original ? "Review" : "Record"} {draftMoney(draft)}
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="currentColor">
                <path d="M2.01 21 23 12 2.01 3 2 10l15 2-15 2z" />
              </svg>
            </button>
          </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
