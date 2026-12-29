/**
 * Floating settlement badge — consumes the server's derived status + flags.
 * Not recomputed locally: whatever the balances endpoint says is what shows.
 *
 * status: "settled" | "owes" | "owed"
 * flag:   { partially_settled: boolean } — rendered as a pulsing half-dot
 *         and the label "Settling" (a modifier, not a fourth state).
 */
export default function SettlementBadge({ status, partiallySettled, onClick }) {
  const bg =
    status === "settled" ? "#4f6f52" : status === "owes" ? "#7a1e2a" : "#77581f";
  const dot = status === "settled" ? "✓" : status === "owes" ? "↓" : "↑";
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="Settlement status"
      className="absolute left-4 top-2.5 flex items-center gap-1.5 rounded-full border border-white/30 px-3 py-1.5 before:absolute before:-inset-y-2 before:inset-x-0 shadow-[0_5px_12px_-3px_rgba(40,26,15,0.38),inset_0_1px_0_rgba(255,255,255,0.18)] transition-transform hover:-translate-y-0.5 active:scale-95"
      style={{ backgroundColor: bg, color: "#f6f1e7" }}
    >
      {partiallySettled ? (
        <span className="relative flex h-3 w-3 items-center justify-center">
          <span className="absolute h-3 w-3 animate-ping rounded-full bg-white/40" />
          <span
            className="h-3 w-3 rounded-full border-2"
            style={{ borderColor: "#f6f1e7", backgroundColor: "transparent" }}
          />
        </span>
      ) : (
        <span className="text-xs font-bold leading-none">{dot}</span>
      )}
      <span className="text-[9px] font-semibold uppercase tracking-[0.1em] leading-none">
        {partiallySettled ? "Settling" : "Settle"}
      </span>
    </button>
  );
}
