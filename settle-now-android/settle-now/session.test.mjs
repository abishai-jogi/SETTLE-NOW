// Test actual browser process shutdown and restore with a disposable profile.
import {chromium,devices} from "playwright";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {randomUUID} from "node:crypto";
import app from "../../settle-now-backend/src/app.js";
import {getPool,query} from "../../settle-now-backend/src/db.js";
const db=new URL(process.env.DATABASE_URL);
assert.equal(db.hostname,"127.0.0.1");
assert.match(db.pathname,/_test\d*$/);
const express=createRequire(new URL("../../settle-now-backend/package.json",import.meta.url))("express");
app.use(express.static(fileURLToPath(new URL("./dist",import.meta.url))));
const server=app.listen(0,"127.0.0.1");
await new Promise(resolve=>server.once("listening",resolve));
const url="http://127.0.0.1:"+server.address().port;
const folder=await mkdtemp(join(tmpdir(),"settle-session-"));
const name="Local-"+randomUUID(), password=randomUUID();
let context;
async function launch(){
  await context?.close();
  context=await chromium.launchPersistentContext(folder,{
    ...devices["Pixel 5"],channel:process.env.BROWSER_CHANNEL || undefined
  });
  const page=context.pages()[0] || await context.newPage();
  page.setDefaultTimeout(9000);
  await page.goto(url);
  return page;
}
async function submit(page,mode){
  await page.fill("#auth-name",name);
  await page.fill("#auth-password",password);
  const reply=page.waitForResponse(r=>r.url().endsWith("/auth/"+mode));
  await page.click("form button[type=submit]");
  const data=await (await reply).json();
  assert.ok(data.user?.id && !data.token);
  if(mode==="signup") await page.getByText("Continue",{exact:true}).click();
  await page.getByText("Your Ledgers",{exact:true}).waitFor();
  return data.user.id;
}
try {
  let page=await launch();
  await page.getByText("Create account",{exact:true}).first().click();
  const user=await submit(page,"signup");
  const cookie=(await context.cookies()).find(c=>c.name==="__Host-settle");
  assert.ok(cookie?.httpOnly && cookie.secure && cookie.expires>Date.now()/1000+29*86400);
  assert.ok(!await page.evaluate(token=>JSON.stringify([sessionStorage,localStorage,document.cookie]).includes(token),cookie.value));
  assert.equal((await context.request.get(url+"/api/me/rooms")).status(),401);
  page=await launch();
  await page.getByText(name,{exact:true}).waitFor();
  const out=page.waitForResponse(r=>r.url().endsWith("/auth/logout"));
  await page.getByText("Sign out",{exact:true}).click();
  assert.equal((await out).status(),204);
  assert.equal((await query("SELECT 1 FROM login_sessions WHERE user_id=$1",[user])).rowCount,0);
  page=await launch();
  await submit(page,"login");
  page=await launch();
  await page.getByText(name,{exact:true}).waitFor();
  await page.evaluate(()=>{
    const hint=Object.keys(localStorage).find(key=>key.endsWith(".browser-session"));
    sessionStorage.setItem(hint.replace("browser-session","session"),"0".repeat(64));
  });
  await page.reload();
  await page.getByText(name,{exact:true}).waitFor();
  await context.setOffline(true);
  await page.reload();
  await page.getByText(/Offline/).first().waitFor();
  await context.setOffline(false);
  await page.getByText(name,{exact:true}).waitFor();
  await query("UPDATE login_sessions SET expires_at=now()-interval '1 minute' WHERE user_id=$1",[user]);
  page=await launch();
  await page.locator("#auth-name").waitFor();
  console.log("Signup and login survive full restart. Cookie isolation, sign-out, reconnect and expiry passed.");
} finally {
  await context?.close();
  server.close();
  await getPool().end();
  await rm(folder,{recursive:true,force:true,maxRetries:3});
}
