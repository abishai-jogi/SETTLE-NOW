import { useEffect, useId, useRef, useState } from "react";
import { clock, contrastInk, money } from "../lib/format.js";
import Avatar from "./Avatar.jsx";

const REVEAL = 52;
const clamp = n => Math.max(0, Math.min(1, n));

export default function MessageBubble({ bill, person, mine, splitLabel, onEdit, onHistory, onDelete }) {
  const gesture = useRef(null);
  const suppressClick = useRef(false);
  const payment = useRef(null);
  const profile = useRef(null);
  const handledTouch = useRef(false);
  const tooltipId = useId();
  const [nameSide, setNameSide] = useState(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open && !nameSide) return;
    const dismiss = event => {
      if (!payment.current?.contains(event.target)) setOpen(false);
      if (!profile.current?.contains(event.target)) setNameSide(null);
    };
    const hideName = () => setNameSide(null);
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("focusin", dismiss);
    document.addEventListener("scroll", hideName, true);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("focusin", dismiss);
      document.removeEventListener("scroll", hideName, true);
    };
  }, [open, nameSide]);

  const [drag, setDrag] = useState(null);
  const progress = drag ?? Number(open);
  const direction = mine ? -1 : 1;
  const showItem = progress >= 0.5;
  const amount = money(Number.isSafeInteger(bill.amount_paise) ? bill.amount_paise / 100 : Number(bill.amount));
  const item = bill.description?.trim() || "No item recorded";
  const time = clock(bill.timestamp);
  const motion = drag === null ? "transition-all duration-200 ease-out motion-reduce:transition-none" : "";

  function toggleName(button) {
    const top = button.closest("main")?.getBoundingClientRect().top ?? 0;
    const side = button.getBoundingClientRect().top - top < 80 ? "below" : "above";
    setNameSide(previous => previous ? null : side);
  }

  function start(event) {
    if (!event.isPrimary || event.button !== 0) return;
    suppressClick.current = false;
    gesture.current = { id: event.pointerId, x: event.clientX, y: event.clientY, horizontal: false };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function move(event) {
    const swipe = gesture.current;
    if (swipe?.id !== event.pointerId) return;
    const dx = event.clientX - swipe.x;
    const dy = event.clientY - swipe.y;
    if (!swipe.horizontal) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 6) return;
      suppressClick.current = true;
      if (Math.abs(dy) >= Math.abs(dx)) {
        gesture.current = null;
        return;
      }
      swipe.horizontal = true;
    }
    setDrag(clamp(Number(open) + direction * dx / REVEAL));
  }

  function finish(event) {
    const swipe = gesture.current;
    if (swipe?.id !== event.pointerId) return;
    if (swipe.horizontal && event.type === "pointerup") {
      const distance = direction * (event.clientX - swipe.x);
      setOpen(Number(open) + distance / REVEAL >= 0.5);
    }
    gesture.current = null;
    setDrag(null);
  }

  return (
    <div className="flex items-end gap-2.5 py-1">
      {!mine && (
        <div className="relative self-center">
          <button
            ref={profile}
            type="button"
            aria-label={`Show payer name · ${person.name}`}
            aria-expanded={Boolean(nameSide)}
            aria-describedby={nameSide ? tooltipId : undefined}
            className="relative flex rounded-full before:absolute before:-inset-1.5"
            onPointerDown={() => { handledTouch.current = false; }}
            onPointerUp={event => {
              if (event.pointerType === "touch" && event.isPrimary) {
                handledTouch.current = true;
                toggleName(event.currentTarget);
              }
            }}
            onClick={event => {
              if (!handledTouch.current || event.detail === 0) toggleName(event.currentTarget);
              handledTouch.current = false;
            }}
            onKeyDown={event => { if (event.key === "Escape") setNameSide(null); }}
          >
            <Avatar person={person} size="sm" />
          </button>
          {nameSide && (
            <span
              id={tooltipId}
              role="tooltip"
              className={`pointer-events-none absolute left-0 z-10 w-max max-w-[70vw] rounded-lg bg-charcoal px-3 py-1.5 text-sm italic leading-tight text-ivory shadow-lg [overflow-wrap:anywhere] ${nameSide === "above" ? "bottom-full mb-2" : "top-full mt-2"}`}
            >
              {person.name}
            </span>
          )}
        </div>
      )}
      <div ref={payment} className="min-w-0 flex-1">
        <div className={`relative flex items-center ${mine ? "justify-end" : "justify-start"}`}>
          <time
            aria-hidden="true"
            className={`pointer-events-none absolute whitespace-nowrap text-[10px] tabular-nums text-faded ${mine ? "right-0" : "left-0"} ${motion}`}
            style={{ opacity: clamp((progress - 0.45) / 0.55) }}
          >
            {time}
          </time>
          <button
            type="button"
            aria-pressed={open}
            aria-label={`${mine ? "You" : person.name} paid ${amount}. Payment details${open ? " · " + item + " · " + time + (splitLabel ? " · " + splitLabel : "") : ""}`}
            onPointerDown={start}
            onPointerMove={move}
            onPointerUp={finish}
            onPointerCancel={finish}
            onLostPointerCapture={finish}
            onClick={event => {
              if (!suppressClick.current || event.detail === 0) setOpen(value => !value);
              suppressClick.current = false;
            }}
            onKeyDown={event => { if (event.key === "Escape") setOpen(false); }}
            className={`relative min-h-12 select-none rounded-2xl px-4 py-2 shadow-md ring-1 ring-black/15 ${mine ? "rounded-br-md" : "rounded-bl-md"} ${motion}`}
            style={{
              backgroundColor: person.color,
              color: contrastInk(person.color),
              maxWidth: `min(26rem, calc(100% - ${REVEAL}px))`,
              touchAction: "pan-y pinch-zoom",
              transform: `translateX(${direction * progress * REVEAL}px)`,
            }}
          >
            <span className={`block leading-snug [overflow-wrap:anywhere] ${showItem ? "text-lg italic" : "font-display text-[1.35rem] tabular-nums"}`}>
              {showItem ? item : amount}
            </span>
          </button>
        </div>
        {open && onHistory && (
          <div className={`flex flex-wrap items-center gap-x-3 text-sm italic text-wine ${mine?"justify-end":"justify-start"}`}>
            {onEdit && <button className="min-h-10 px-1" onClick={()=>{setOpen(false);onEdit();}}>Edit</button>}
            <button className="min-h-10 px-1" onClick={()=>{setOpen(false);onHistory();}}>
              {bill.revision ? "Edited · History" : "History"}
            </button>
            {onDelete && <button className="min-h-11 px-1" onClick={()=>{setOpen(false);onDelete();}}>Delete</button>}
          </div>
        )}
      </div>
    </div>
  );
}
