import {useEffect,useState} from "react";
import {QRCodeSVG} from "qrcode.react";
import {paymentApi} from "../lib/storage.js";
import {paymentLinks,isAppleMobile} from "../lib/upi.js";
import {formatPaise,toPaise} from "../lib/money.js";
import {genUuid} from "../lib/uid.js";

const action="block w-full rounded-lg bg-sage p-3 text-center font-semibold text-ivory transition active:scale-[.98] disabled:opacity-50";
const small="rounded-lg border border-gold/40 px-2 py-2 text-sm font-semibold";
export function paymentError(error) {
  return ({
    profile_changed:"The UPI ID changed. Check with the recipient before doing anything else.",
    balance_changed:"The balance changed. Check the transfer together before settling.",
    awaiting_confirmation:"A payment already awaits confirmation.",
    already_resolved:"This payment has already been reviewed."
  })[error.message] || "Couldn’t verify the update. Check the ledger before trying again.";
}
export default function UpiPayment({room,recipient,due,refresh,back}) {
  const [draft,setDraft]=useState(()=>(due/100).toFixed(2));
  const [profile,setProfile]=useState(null);
  const [message,setMessage]=useState("");
  const [review,setReview]=useState(null);
  const [busy,setBusy]=useState(false);
  const [qr,setQr]=useState(false);
  const path="/rooms/"+room;
  const apple=isAppleMobile();
  const amount=toPaise(draft);
  const valid=amount>0 && amount<=due && amount<=99999999999;
  useEffect(()=>{
    let active=true;
    paymentApi(path+"/upi/"+recipient).then(data=>{
      if (!active) return;
      if (data.due!==due) setMessage("Balance changed. Check all balances again.");
      else if (!data.profile) setMessage("No UPI ID yet. Ask them to add it in Profile settings, or record a manual payment.");
      else setProfile(data.profile);
    }).catch(error=>{if(active) setMessage(paymentError(error));});
    return ()=>{active=false;};
  },[path,recipient,due]);

  async function copy(value,label){
    try { await navigator.clipboard.writeText(value); setMessage(label+" copied."); }
    catch {setMessage("Copy unavailable. Press and hold the value to copy it.");}
  }
  async function claim(){
    if (!review || busy) return;
    setBusy(true);
    try {
      await paymentApi(path+"/claims","POST",{recipient,amountPaise:amount,reference:review.id,revision:profile.revision});
      back(); refresh();
    } catch (error) { setMessage(paymentError(error)); }
    finally { setBusy(false); }
  }
  return <div className="space-y-3">
    {message && <p role="status" className="text-center text-wine">{message}</p>}
    {!profile ? !message && <p role="status">Checking recipient…</p> : !review ?
      <form className="space-y-3" onSubmit={event=>{
        event.preventDefault();
        if (!valid) return;
        const id=genUuid();
        setReview({id,...paymentLinks(profile,amount,id)});
      }}>
        <label className="block">Pay in rupees
          <input className="mt-1 w-full rounded-lg border border-gold/50 bg-white/60 p-3 font-display text-xl"
            inputMode="decimal" value={draft} onChange={e=>setDraft(e.target.value)} onFocus={e=>e.target.select()} />
        </label>
        <p aria-live="polite" className="text-center italic">{valid?"Left after confirmation · "+formatPaise(due-amount):"Enter a positive amount up to "+formatPaise(due)}</p>
        <button className={action} disabled={!valid}>Review payment</button>
      </form> :
      <>
        <div className="rounded-xl border border-gold/40 bg-parchment p-3 text-center">
          <p className="text-sm italic text-wine">Unpaid · verify in your UPI app</p>
          <p className="break-words font-display text-xl">{profile.name}</p>
          <p className="select-all break-all">{profile.vpa}</p>
          <p className="select-all font-display text-2xl">₹{review.amount}</p>
          <p className="text-sm">Ref · {review.id.slice(-8)}</p>
        </div>
        <a href={apple?review.google:review.upi} className={action}
          onClick={()=>setMessage("Return here after paying. If no app opens, copy the details or use the QR code.")}>
          {apple?"Open Google Pay":"Open UPI app"}
        </a>
        <div className="grid grid-cols-2 gap-2">
          <button className={small} onClick={()=>copy(profile.vpa,"UPI ID")}>Copy UPI ID</button>
          <button className={small} onClick={()=>copy(review.amount,"Amount")}>Copy Amount</button>
          <button className={small+" col-span-2"} aria-expanded={qr} onClick={()=>setQr(!qr)}>{qr?"Hide":"Show"} UPI QR</button>
        </div>
        {qr && <QRCodeSVG className="mx-auto max-w-full" value={review.upi} size={212} marginSize={4} title="Scan in a UPI app" />}
        <p className="text-center text-sm italic">Only claim a successful transfer. Your balance changes when {profile.name} confirms receipt.</p>
        <button className={action+" bg-charcoal"} disabled={busy} onClick={claim}>{busy?"Submitting…":"I've paid"}</button>
        <button disabled={busy} className="w-full text-wine" onClick={back}>Cancel without claiming</button>
      </>}
  </div>;
}
