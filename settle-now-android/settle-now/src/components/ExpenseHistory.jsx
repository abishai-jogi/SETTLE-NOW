import { useEffect, useRef, useState } from "react";
import { expenseHistory } from "../lib/storage.js";
import { formatPaise } from "../lib/money.js";

const modes={EQUAL:"Equal",EXACT:"Exact",SHARES:"Shares",PERCENT:"Percentage"};
const when=stamp=>new Date(Number(stamp)).toLocaleString(undefined,{dateStyle:"medium",timeStyle:"short"});

function Version({data,by,date,label,name}){
  return <li className="border-t border-gold/40 py-4">
    <div className="flex items-baseline justify-between gap-2">
      <span className="text-sm italic text-wine">{label}</span>
      <span className="font-display text-xl">{formatPaise(data.amount)}</span>
    </div>
    <p className="break-words text-lg">{data.description||"No item recorded"}</p>
    <p className="break-words text-sm italic text-faded">{by} · {when(date)}</p>
    <details className="mt-2">
      <summary className="cursor-pointer py-1 text-wine">{modes[data.type]} split · {data.shares.length}</summary>
      {data.shares.map(part=><div key={part.user_id} className="flex justify-between gap-3">
        <span className="min-w-0 break-words">{name(part.user_id)}</span>
        <span>{formatPaise(part.share_paise)}</span>
      </div>)}
    </details>
  </li>;
}

export default function ExpenseHistory({bill,members,onClose}){
  const dialog=useRef(null);
  const [data,setData]=useState(null);
  const [retry,setRetry]=useState(0);
  const name=id=>members.find(m=>m.id===id)?.name||"Former member";
  useEffect(()=>{dialog.current.showModal();},[]);
  useEffect(()=>{
    let active=true;
    setData(null);
    expenseHistory(bill).then(value=>{if(active)setData(value);})
      .catch(()=>{if(active)setData(false);});
    return ()=>{active=false;};
  },[bill,retry]);
  const first=data?.edits?.at(-1)?.previous ?? {amount:bill.amount_paise,description:bill.description,
    type:bill.splitType,shares:bill.shares_paise};
  return <dialog ref={dialog} onClose={onClose} aria-label="Expense history"
    className="paper m-auto max-h-[85dvh] w-[92vw] max-w-md overflow-y-auto rounded-2xl border border-gold/50 bg-ivory px-5 text-charcoal shadow-xl backdrop:bg-charcoal/50">
    <header className="sticky top-0 flex items-center justify-between gap-3 bg-ivory py-3">
      <h2 className="font-display text-2xl">Expense history</h2>
      <button className="min-h-11 text-wine" onClick={()=>dialog.current.close()}>Close</button>
    </header>
    {data===null ? <p role="status" className="pb-5">Loading history…</p> :
      !data ? <p className="pb-5">History unavailable. <button className="text-wine underline" onClick={()=>setRetry(v=>v+1)}>Retry</button></p> :
      <ol>{data.edits.map((edit,i)=><Version key={edit.revision} name={name}
        data={edit.replacement} by={name(edit.editor)} date={edit.edited_at}
        label={edit.replacement.action==="removed"?"Deleted":edit.replacement.action==="restored"?"Restored":
          i===0?"Current · edit "+edit.revision:"Edit "+edit.revision}/>)}
        <Version name={name} data={first} by={name(bill.payerId)} date={bill.timestamp}
          label={data.edits.length?"Original expense":"Original expense · no edits"}/>
      </ol>}
  </dialog>;
}
