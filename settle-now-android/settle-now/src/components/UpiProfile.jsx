import {useRef,useState} from "react";
import {RecoverySettings} from "./Recovery.jsx";
import {paymentApi} from "../lib/storage.js";

export default function UpiProfile() {
  const dialog=useRef(null);
  const [value,setValue]=useState("");
  const [ready,setReady]=useState(false);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState("");
  const [opened,setOpened]=useState(false);
  async function open(){
    setMessage(""); setReady(false); setValue(""); setBusy(true);
    setOpened(true);
    dialog.current.showModal();
    try {
      const {vpa}=await paymentApi("/me/upi");
      setValue(vpa); setReady(true);
    } catch { setMessage("Couldn’t load your profile. Reconnect and try again."); }
    finally { setBusy(false); }
  }
  async function save(event){
    event.preventDefault();
    if (busy || !ready) return;
    setBusy(true); setMessage("");
    try {
      const {vpa}=await paymentApi("/me/upi","PUT",{vpa:value});
      setValue(vpa); setMessage(vpa?"UPI ID saved.":"UPI ID removed.");
    } catch (error) {
      setMessage(error.message==="invalid_upi"?"Enter a valid UPI ID such as name@bank.":"Save unconfirmed. Reopen your profile to check.");
    } finally { setBusy(false); }
  }
  return <>
    <button onClick={open} disabled={busy} className="min-h-11">Profile settings</button>
    <dialog ref={dialog} onClose={()=>{setValue("");setOpened(false);}} aria-label="Profile settings"
      className="m-auto max-h-[85dvh] w-[calc(100%-2rem)] max-w-sm overflow-y-auto rounded-2xl bg-ivory p-5 text-left not-italic text-charcoal shadow-xl backdrop:bg-charcoal/50">
      <form onSubmit={save} className="space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="font-display text-xl">Profile settings</h2>
          <button type="button" aria-label="Close profile" className="w-11 text-2xl" onClick={()=>dialog.current.close()}>×</button>
        </div>
        <label className="block">Your UPI ID · optional
          <input autoCapitalize="none" autoComplete="off" spellCheck={false} maxLength={100}
            className="mt-2 block w-full rounded-lg border border-gold/50 bg-white/60 p-3"
            placeholder="name@bank" value={value} disabled={!ready || busy}
            onChange={e=>{setValue(e.target.value);setMessage("");}} />
        </label>
        <p className="text-sm italic text-faded">Roommates can see this when they owe you money. Check the ID carefully. Leave it blank and save to remove it.</p>
        {message && <p role="status">{message}</p>}
        <button disabled={!ready || busy} className="w-full rounded-lg bg-sage p-3 text-ivory disabled:opacity-50">{busy?"Please wait…":"Save UPI ID"}</button>
      </form>
      {opened && <RecoverySettings/>}
    </dialog>
  </>;
}
