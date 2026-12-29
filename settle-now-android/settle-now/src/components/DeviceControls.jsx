import UpiProfile from "./UpiProfile.jsx";
import {useEffect,useState} from "react";
import {pushSettings} from "../lib/storage.js";

let promptEvent;
window.addEventListener("beforeinstallprompt", event => {
  event.preventDefault();
  promptEvent=event;
});
const installed = () => window.matchMedia("(display-mode: standalone)").matches || navigator.standalone;
const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform==="MacIntel" && navigator.maxTouchPoints>1);

export default function DeviceControls() {
  const [standalone,setStandalone]=useState(installed);
  const [message,setMessage]=useState("");
  const [config,setConfig]=useState(null);
  const [busy,setBusy]=useState(false);
  useEffect(()=>{
    const done=()=>{setStandalone(true);setMessage("");};
    window.addEventListener("appinstalled",done);
    if (supported && Notification.permission!=="denied") {
      navigator.serviceWorker.ready.then(async registration=>{
        const sub=await registration.pushManager.getSubscription();
        setConfig(await pushSettings("status",{endpoint:sub?.endpoint}));
      }).catch(()=>setConfig(null));
    }
    return ()=>window.removeEventListener("appinstalled",done);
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
    if (ios && !standalone) return install();
    if (!supported) return setMessage("This browser doesn’t support alerts. You can still use the ledger.");
    if (Notification.permission==="denied") return setMessage("Alerts are blocked in your browser settings. Your ledger still works.");
    if (!config?.key && !config?.enabled) return setMessage("Alerts aren’t available right now. Your ledger still works.");
    setBusy(true);
    try {
      if (!config.enabled && await Notification.requestPermission()!=="granted") {
        setMessage("Alerts are off. Your ledger still works.");
        return;
      }
      const manager=(await navigator.serviceWorker.ready).pushManager;
      if (config.enabled) {
        const sub=await manager.getSubscription();
        if (sub) {
          await pushSettings("disable",{endpoint:sub.endpoint});
          await sub.unsubscribe();
        }
        setMessage("Alerts are off on this device.");
      } else {
        const sub=await manager.subscribe({userVisibleOnly:true,applicationServerKey:config.key});
        await pushSettings("enable",sub.toJSON());
        setMessage("Private alerts are on for this sign-in. Check again after signing in.");
      }
      setConfig({...config,enabled:!config.enabled});
    } catch { setMessage("Couldn’t update alerts. Check your connection and browser settings."); }
    finally { setBusy(false); }
  }
  return <section aria-label="This device" className="mx-auto mb-4 w-full max-w-sm text-center">
    <div className="flex flex-wrap justify-center gap-x-4 text-base italic text-wine">
      <UpiProfile />
      {!standalone && <button className="min-h-11" onClick={install}>Install app</button>}
      <button className="min-h-11" disabled={busy} onClick={toggle}>{config?.enabled?"Turn off alerts":"Enable alerts"}</button>
    </div>
    {message && <p role="status" className="rounded-xl border border-gold/40 bg-ivory p-3">{message}</p>}
  </section>;
}
