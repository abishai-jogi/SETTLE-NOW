import { useState } from "react";
import { recoverAccount } from "../lib/storage.js";

const field="mt-1 block w-full rounded-lg border border-gold/50 bg-ivory px-3 py-2.5 text-lg outline-none focus:border-wine";
const primary="min-h-11 w-full rounded-lg bg-wine px-3 py-3 text-ivory disabled:opacity-50";
const link="min-h-11 w-full italic text-wine underline underline-offset-4";

export function CodeCard({code}) {
  const [copy,setCopy]=useState("Copy code");
  async function copyCode(){
    try {
      await navigator.clipboard.writeText(code);
      setCopy("Copied");
    } catch { setCopy("Select the code to copy it"); }
  }
  return <div className="mt-5 rounded-xl border border-gold/50 bg-parchment/50 p-4 text-center">
    <h3 className="font-display text-xl">Save your recovery code</h3>
    <p className="mt-2 text-sm leading-snug text-faded">Keep this single-use code in a password manager. Anyone with your name and code can reset your password. You won’t see this code again.</p>
    <code className="mt-3 block select-all break-all font-mono text-sm leading-6 text-charcoal">{code}</code>
    <button type="button" className={link} onClick={copyCode} aria-live="polite">{copy}</button>
  </div>;
}

function failure(error,invalid) {
  if(error.message==="slow_down") return "Too many attempts. Wait a minute and try again.";
  if(error.message==="invalid") return invalid;
  return "Couldn’t confirm the change. Check your connection before trying again.";
}

export function RecoverySettings(){
  const [code,setCode]=useState("");
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  async function generate(e){
    e.preventDefault();
    if(busy)return;
    const form=e.currentTarget;
    setBusy(true);
    setError("");
    try {
      setCode(await recoverAccount("me/recovery-code",{password:form.elements.current.value}));
    } catch(err){ setError(failure(err,"Check your current password.")); }
    finally { form.reset();setBusy(false); }
  }
  return <details className="mt-5 border-t border-gold/40 pt-3">
    <summary className="cursor-pointer py-2 font-display text-lg">Account recovery</summary>
    {code ? <CodeCard code={code}/> :
      <form className="space-y-3" onSubmit={generate}>
        <p className="text-sm text-faded">Generate a backup code while you know your password. This replaces any earlier code immediately.</p>
        <label className="block">Current password
          <input name="current" className={field} type="password" required minLength={8} maxLength={256} autoComplete="current-password"/>
        </label>
        {error&&<p role="alert" className="text-wine">{error}</p>}
        <button disabled={busy} className={primary}>{busy?"Generating…":"Generate recovery code"}</button>
      </form>}
  </details>;
}

export function ResetPassword({initialName,onBack}) {
  const [name,setName]=useState(initialName);
  const [replacement,setReplacement]=useState("");
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  async function reset(e) {
    e.preventDefault();
    if(busy)return;
    const fields=new FormData(e.currentTarget);
    const password=fields.get("password");
    if(!name.trim())return setError("Enter your account name.");
    if(password!==fields.get("confirm"))return setError("The passwords don’t match.");
    setBusy(true);
    setError("");
    try {
      setReplacement(await recoverAccount("auth/reset",{name:name.trim(),code:fields.get("code"),password}));
    } catch(err) {
      setError(failure(err,"Check your name and recovery code. A used or replaced code won’t work."));
    } finally {setBusy(false);}
  }
  return <section>
    <h2 className="text-center font-display text-2xl">{replacement?"Password changed":"Reset password"}</h2>
    <div className="gold-hairline my-4"/>
    {replacement ? <>
      <p role="status" className="text-center text-faded">You’re signed out on all devices. Sign in with your new password and check your alerts.</p>
      <CodeCard code={replacement}/>
    </> : <form className="space-y-4" onSubmit={reset}>
      <label className="block">Account name
        <input required autoComplete="username" maxLength={60} value={name} onChange={e=>setName(e.target.value)} className={field}/>
      </label>
      <label className="block">Recovery code
        <input required name="code" autoComplete="off" spellCheck={false} maxLength={80} className={field+" font-mono text-base"} placeholder="XXXX-XXXX-…"/>
      </label>
      <label className="block">New password
        <input required type="password" name="password" minLength={8} maxLength={256} autoComplete="new-password" placeholder="At least 8 characters" className={field}/>
      </label>
      <label className="block">Confirm new password
        <input required type="password" name="confirm" minLength={8} maxLength={256} autoComplete="new-password" className={field}/>
      </label>
      <p className="text-sm italic text-faded">Resetting signs you out everywhere. Your ledgers stay intact.</p>
      {error&&<p role="alert" className="text-wine">{error}</p>}
      <button disabled={busy} className={primary}>{busy?"Resetting…":"Reset password"}</button>
      <details className="text-sm text-faded">
        <summary className="cursor-pointer py-1">Don’t have a recovery code?</summary>
        <p>Check your password manager. If you still know your password, generate a code under Profile settings → Account recovery. A name or room code alone can’t recover your account.</p>
      </details>
    </form>}
    <button type="button" disabled={busy} className={link} onClick={()=>onBack(name.trim())}>Back to sign in</button>
  </section>;
}
