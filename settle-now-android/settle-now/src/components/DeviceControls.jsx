import {useEffect,useRef,useState} from "react";
import UpiProfile from "./UpiProfile.jsx";
import {notifications,pushSettings} from "../lib/storage.js";

let promptEvent;
window.addEventListener("beforeinstallprompt", event => {
  event.preventDefault();
  promptEvent=event;
});
const installed = () => Boolean(window.matchMedia("(display-mode: standalone)").matches || navigator.standalone);
const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform==="MacIntel" && navigator.maxTouchPoints>1);
const labels={
  removed:"A shared expense was deleted", restored:"A shared expense was restored",
  edited:"A shared expense was edited",
  expense:"A shared expense was recorded", claimed:"Review a payment claim",
  payment:"A payment was recorded", partial:"Partial payment recorded",
  cleared:"Balance cleared", reminder:"Outstanding balance",
  cancelled:"A payment claim was cancelled", declined:"Your payment claim was declined",
  voided:"A payment record was voided"
};
const zone=Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const defaults={muted:[],reminders:true,start:null,end:null,zone};
const primary="min-h-11 rounded-xl bg-wine px-4 text-ivory disabled:opacity-50";
const secondary="min-h-11 text-wine underline underline-offset-4 disabled:opacity-50";

export default function DeviceControls({ledgers,onSelectLedger}) {
  const [standalone,setStandalone]=useState(installed);
  const [message,setMessage]=useState("");
  const [config,setConfig]=useState(null);
  const [busy,setBusy]=useState(false);
  const [items,setItems]=useState([]);
  const [failed,setFailed]=useState(false);
  const [prefs,setPrefs]=useState(defaults);
  const [open,setOpen]=useState(false);
  const [settings,setSettings]=useState(false);
  const dialog=useRef(null);
  const version=useRef(0);
  const unread=items.filter(n=>n.unread);
  async function refresh(){
    const current=++version.current;
    try {
      const data=await notifications();
      if(current===version.current){setItems(data);setFailed(false);}
    } catch {if(current===version.current)setFailed(true);}
  }
  async function status(){
    try {
      const registration=supported ? await navigator.serviceWorker.getRegistration() : null;
      const sub=await registration?.pushManager?.getSubscription();
      const result=await pushSettings("status",{endpoint:sub?.endpoint});
      setConfig({...result,enabled:result.enabled && supported && Notification.permission==="granted"});
    } catch { setConfig(null); }
  }
  useEffect(()=>{
    const done=()=>{setStandalone(true);setMessage("");};
    const visible=()=>{if(!document.hidden){refresh();status();}};
    const pushed=e=>{if(e.data?.type==="inbox-changed")refresh();};
    visible();
    window.addEventListener("online",visible);
    window.addEventListener("appinstalled",done);
    document.addEventListener("visibilitychange",visible);
    navigator.serviceWorker?.addEventListener("message",pushed);
    return ()=>{
      window.removeEventListener("online",visible);
      window.removeEventListener("appinstalled",done);
      document.removeEventListener("visibilitychange",visible);
      navigator.serviceWorker?.removeEventListener("message",pushed);
    };
  },[]);
  async function install(){
    if (promptEvent) {
      const prompt=promptEvent;
      promptEvent=null;
      await prompt.prompt();
    } else setMessage(ios ? "In Safari, tap Share, then Add to Home Screen. Open the icon to enable alerts." :
      "Open the browser menu and choose Install app or Add to Home screen.");
  }
  async function toggle(){
    if(ios&&!standalone)return install();
    if(!supported)return setMessage("This browser doesn’t support push. Your inbox still works.");
    if(Notification.permission==="denied")return setMessage("Alerts are blocked. Allow notifications in your browser or device settings.");
    if(!config){await status();return setMessage("Please try enabling alerts again.");}
    if(!config.key&&!config.enabled)return setMessage("Push isn’t configured on the server. Your inbox still works.");
    setBusy(true);
    try {
      if(!config.enabled && await Notification.requestPermission()!=="granted"){
        setMessage("Alerts are off. Your inbox still works.");
        return;
      }
      const manager=(await navigator.serviceWorker.ready).pushManager;
      const sub=await manager.getSubscription();
      if(config.enabled){
        if(sub){
          await pushSettings("disable",{endpoint:sub.endpoint});
          await sub.unsubscribe();
        }
        setMessage("Push alerts are off on this device.");
      } else {
        const key=Uint8Array.from(atob(config.key.replace(/-/g,"+").replace(/_/g,"/")+"="),c=>c.charCodeAt(0));
        if(sub?.options.applicationServerKey && !key.every((v,i)=>v===new Uint8Array(sub.options.applicationServerKey)[i])) await sub.unsubscribe();
        const subscription=await manager.subscribe({userVisibleOnly:true,applicationServerKey:key});
        await pushSettings("enable",subscription.toJSON());
        setMessage("Alerts are on for this sign-in. Send a test from Inbox → Settings.");
      }
      await status();
    } catch {setMessage("Couldn’t update alerts. Check your connection and notification permissions.");}
    finally {setBusy(false);}
  }
  async function test(){
    setBusy(true);
    try{
      const sub=await (await navigator.serviceWorker.ready).pushManager.getSubscription();
      if(!sub)throw {status:410};
      await pushSettings("test",{endpoint:sub.endpoint});
      setMessage("Test accepted. Look for a Settle Now notification on this device.");
    } catch(error){
      setMessage(error.status===429?"Wait a minute between tests.":error.status===410?"Subscription expired. Enable alerts again.":"Test failed. Check your connection or push configuration.");
      await status();
    } finally{setBusy(false);}
  }
  async function mark(list){
    const ids=list.filter(n=>n.unread).map(n=>n.id);
    if(!ids.length)return;
    await notifications("/read",{ids});
    ++version.current;
    setItems(old=>old.map(n=>ids.includes(n.id)?{...n,unread:false}:n));
  }
  async function openEntry(item){
    try{await mark([item]);}catch{setFailed(true);}
    history.replaceState(null,"","/?"+new URLSearchParams({room:item.room,entry:item.entry}));
    dialog.current.close();
    onSelectLedger(item.room);
  }
  async function save(e){
    e.preventDefault();
    const data={...prefs,muted:prefs.muted.filter(id=>ledgers.some(l=>l.id===id))};
    if(data.start && data.start===data.end)return setMessage("Choose different start and end times.");
    setBusy(true);
    try{
      await notifications("/preferences",data);
      setConfig(old=>({...old,preferences:data}));
      setMessage("Preferences saved across your devices.");
    }catch{setMessage("Couldn’t save preferences. Check your connection and try again.");}
    finally{setBusy(false);}
  }
  function showSettings(){
    setPrefs(config?.preferences||defaults);
    setSettings(true);setMessage("");
  }
  const toggleButton=<button className="min-h-11 text-wine" disabled={busy} onClick={toggle}>{config?.enabled?"Turn off alerts":"Enable alerts"}</button>;
  return <section aria-label="This device" className="mx-auto mb-4 w-full max-w-sm text-center">
    <div className="flex flex-wrap items-center justify-center gap-x-4 text-base italic text-wine">
      <UpiProfile />
      {!standalone && <button className="min-h-11" onClick={install}>Install app</button>}
      {toggleButton}
      <button className="inline-flex min-h-11 items-center gap-1" onClick={()=>{
        setOpen(true);setSettings(false);setMessage("");dialog.current.showModal();refresh();status();
      }}>
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"><path d="M4 17h16l-2-4V9a6 6 0 0 0-12 0v4zM10 20q2 3 4 0M12 3V1"/></svg>
        Inbox {unread.length>0&&<span className="rounded-full bg-wine px-1.5 text-sm text-ivory">{unread.length}</span>}
      </button>
    </div>
    {!open && message && <p role="status" className="rounded-xl border border-gold/40 bg-ivory p-3">{message}</p>}
    <dialog ref={dialog} aria-labelledby="inbox-title" onClose={()=>{setOpen(false);setMessage("");}}
      className="paper m-auto max-h-[85dvh] w-[92vw] max-w-md overflow-y-auto rounded-2xl border border-gold/50 bg-ivory p-5 text-left text-ink shadow-xl backdrop:bg-charcoal/50">
      <header className="flex items-center justify-between gap-2">
        <h2 id="inbox-title" className="font-display text-2xl">{settings?"Alert settings":"Inbox"}</h2>
        <button className="min-h-11 px-1 text-wine" onClick={()=>dialog.current.close()}>Close</button>
      </header>
      <div className="gold-hairline my-2"/>
      {open&&message&&<p role="status" className="my-2 rounded-lg bg-parchment p-3">{message}</p>}
      {settings ? <>
        <button className={secondary} onClick={()=>{setSettings(false);setMessage("");refresh();}}>Back to inbox</button>
        <h3 className="font-display text-lg">This device</h3>
        <p className="text-faded">{!config?"Checking connection…":!config.key?"Server push is unavailable.":config.enabled?"Alerts are on for this sign-in.":"Alerts are off."}</p>
        <div className="flex items-center justify-between gap-3">
          {toggleButton}
          {config?.enabled&&<button className={primary} disabled={busy} onClick={test}>Send test</button>}
          {!config&&<button className={secondary} onClick={status}>Retry</button>}
        </div>
        <p className="text-sm italic text-faded">Lock-screen alerts hide names and amounts. Check alerts after signing in again.</p>
        {config&&<form onSubmit={save} className="mt-5 space-y-3">
          <h3 className="font-display text-lg">Push preferences</h3>
          <label className="flex min-h-11 items-center justify-between">Daily balance reminders
            <input type="checkbox" checked={prefs.reminders} onChange={e=>setPrefs({...prefs,reminders:e.target.checked})}/>
          </label>
          {!config.cron&&<p className="text-sm text-wine">Scheduled reminders are unavailable on the server.</p>}
          <label className="flex min-h-11 items-center justify-between">Quiet hours
            <input type="checkbox" checked={prefs.start!==null} onChange={e=>setPrefs({...prefs,zone,start:e.target.checked?"22:00":null,end:e.target.checked?"07:00":null})}/>
          </label>
          {prefs.start!==null&&<div className="grid grid-cols-2 gap-2">
            {["start","end"].map(k=><label key={k}>{k==="start"?"From":"Until"}
              <input className="block w-full rounded-lg border border-gold/50 p-2" required type="time" value={prefs[k]} onChange={e=>setPrefs({...prefs,[k]:e.target.value})}/>
            </label>)}
            <p className="col-span-2 text-sm italic text-faded">{prefs.zone}</p>
          </div>}
          {ledgers.length>0&&<fieldset>
            <legend className="font-display text-lg">Mute ledgers</legend>
            {ledgers.map(l=><label className="flex min-h-11 items-center justify-between gap-2 break-all" key={l.id}>{l.name}
              <input type="checkbox" checked={prefs.muted.includes(l.id)} onChange={e=>setPrefs({...prefs,muted:e.target.checked?[...prefs.muted,l.id]:prefs.muted.filter(id=>id!==l.id)})}/>
            </label>)}
          </fieldset>}
          <p className="text-sm italic text-faded">These choices apply across devices. Your inbox still receives every update.</p>
          <button disabled={busy} className={primary+" w-full"}>Save preferences</button>
        </form>}
      </> : <>
        <div className="flex items-center justify-between">
          <button className={secondary} onClick={showSettings}>Settings</button>
          {unread.length>0&&<button className={secondary} onClick={()=>mark(unread).catch(()=>setFailed(true))}>Mark all read</button>}
        </div>
        {failed?<p role="status">Couldn’t update your inbox. <button className={secondary} onClick={refresh}>Retry</button></p>:
          !items.length&&<p className="py-6 text-center italic text-faded">No recent alerts</p>}
        {items.map(n=><button key={n.id} onClick={()=>openEntry(n)} className="block w-full border-b border-gold/25 py-3 text-left">
          <span className="flex items-center justify-between gap-3">
            <span className="truncate font-display">{n.ledger}</span>
            {n.unread&&<span className="text-xs uppercase tracking-wider text-wine">New</span>}
          </span>
          <span className="block break-words">{n.kind==="joined"?n.member+" joined the ledger":n.kind==="claimed"&&n.claim_state!=="WAITING"?"Payment claim resolved":labels[n.kind]||"Ledger updated"}</span>
          <time className="text-sm italic text-faded">{new Date(n.created).toLocaleString(undefined,{dateStyle:"medium",timeStyle:"short"})}</time>
        </button>)}
        <p className="pt-4 text-center text-sm italic text-faded">Latest 100 updates from the last 30 days</p>
      </>}
    </dialog>
  </section>;
}
