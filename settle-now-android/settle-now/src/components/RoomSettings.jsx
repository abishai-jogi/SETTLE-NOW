import { useEffect, useRef, useState } from "react";
import { paymentApi, purgeLedgerEverywhere } from "../lib/storage.js";

const reasons = {
  unsettled:"Settle all balances and pending payments with this member first.",
  owner_only:"Only the owner can do this.",
  invalid_member:"Membership changed. Reopen settings.",
  choose_owner:"Select another owner first.",
  code_busy:"Try generating another code."
};

export default function RoomSettings({ledger, members, user, refresh, onLeave, sync}) {
  const dialog=useRef(null);
  const owner=ledger.createdBy===user.id;
  const others=members.filter(m=>m.id!==user.id);
  const [name,setName]=useState(ledger.name);
  const [successor,setSuccessor]=useState("");
  const [confirm,setConfirm]=useState(null);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState("");
  useEffect(()=>setName(ledger.name),[ledger.name]);
  const disabled=busy||sync!=="Synced";
  function ask(action,member) {
    setConfirm({action,member});setMessage("");
  }
  async function change({action,member}) {
    if(disabled)return;
    setBusy(true);setMessage("");
    try {
      await paymentApi("/rooms/"+ledger.id+"/settings","PATCH",{action,name,member:member?.id,successor});
      if(action==="leave"){purgeLedgerEverywhere(ledger.id);onLeave();return;}
      setMessage(action==="rename"?"Name saved.":action==="remove"?"Member removed. Invite code changed.":"Invite code changed.");
      refresh();
    } catch(err) {
      setMessage(reasons[err.message]||"Couldn’t verify the change. Check the ledger before retrying.");
      refresh();
    } finally {setConfirm(null);setBusy(false);}
  }
  return <>
    <button aria-label="Room settings" aria-haspopup="dialog" className="min-h-11 px-2 text-champagne"
      onClick={()=>{setConfirm(null);setMessage("");setName(ledger.name);setSuccessor("");dialog.current.showModal();}}>Room</button>
    <dialog ref={dialog} aria-label="Room settings" onCancel={e=>{if(busy)e.preventDefault();}}
      className="paper m-auto w-[92vw] max-w-md max-h-[86dvh] overflow-y-auto rounded-2xl border border-gold/50 bg-ivory px-5 pb-5 text-charcoal shadow-xl backdrop:bg-charcoal/50">
      <header className="flex items-center justify-between py-3">
        <h2 className="font-display text-2xl italic">Room settings</h2>
        <button className="min-h-11 text-wine" disabled={busy} onClick={()=>dialog.current.close()}>Close</button>
      </header>
      {message&&<p role="status" className="mb-3 text-wine">{message}</p>}
      {confirm ? <div>
        <p className="break-words font-display text-xl">{confirm.action==="rotate"?"Change the invite code?":confirm.action==="leave"?"Leave this room?":"Remove "+confirm.member.name+"?"}</p>
        <p className="my-3">The old code will stop working. {confirm.action!=="rotate"&&"Past entries stay in the room. Recurring bills involving the departing member will stop."}</p>
        {owner&&confirm.action==="leave"&&<label>New owner
          <select value={successor} onChange={e=>setSuccessor(e.target.value)} className="mb-3 block h-11 w-full rounded-lg border border-gold/50 px-2">
            <option value="">Choose a roommate</option>
            {others.map(m=><option key={m.id} value={m.id}>{m.name}</option>)}
          </select>
        </label>}
        <div className="flex justify-between">
          <button className="min-h-11" disabled={busy} onClick={()=>setConfirm(null)}>Cancel</button>
          <button className="min-h-11 rounded-xl bg-wine px-4 text-ivory disabled:opacity-50"
            disabled={disabled||(owner&&confirm.action==="leave"&&!successor)} onClick={()=>change(confirm)}>
            {busy?"Saving…":confirm.action==="rotate"?"Change code":confirm.action==="remove"?"Confirm removal":"Confirm leave"}
          </button>
        </div>
      </div> : <>
        {owner?<form onSubmit={e=>{e.preventDefault();change({action:"rename"});}} className="flex gap-2">
          <input aria-label="Room name" className="min-w-0 flex-1 rounded-lg border border-gold/50 bg-ivory px-3" required maxLength={100} value={name} onChange={e=>setName(e.target.value)}/>
          <button className="min-h-11 px-1 text-wine disabled:opacity-40" disabled={disabled||!name.trim()||name.trim()===ledger.name}>Rename</button>
        </form>:<p className="break-words font-display text-lg">{ledger.name}</p>}
        <div className="my-3 flex items-center justify-between border-y border-gold/40 py-2">
          <span>Invite code <strong className="select-all font-mono">{ledger.inviteCode}</strong></span>
          {owner&&<button className="min-h-11 text-wine" disabled={disabled} onClick={()=>ask("rotate")}>Regenerate</button>}
        </div>
        {members.map(m=><div key={m.id} className="flex min-h-11 items-center justify-between gap-3">
          <span className="min-w-0 break-words">{m.name}{m.id===user.id?" · You":""}</span>
          {m.id===ledger.createdBy?<em>Owner</em>:owner&&<button disabled={disabled} className="min-h-11 text-wine" onClick={()=>ask("remove",m)}>Remove</button>}
        </div>)}
        {(!owner||others.length>0)&&<button disabled={disabled} onClick={()=>ask("leave")} className="mt-3 min-h-11 w-full rounded-xl border border-wine/40 text-wine">Leave room</button>}
      </>}
    </dialog>
  </>;
}
