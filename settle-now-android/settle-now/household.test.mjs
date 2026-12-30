// Run from the repository root against a disposable, local PostgreSQL fixture only.
import {chromium,devices} from "playwright";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import app from "../../settle-now-backend/src/app.js";
import {getPool} from "../../settle-now-backend/src/db.js";
const db=new URL(process.env.DATABASE_URL);
assert.equal(db.hostname,"127.0.0.1");
assert.match(db.pathname,/_test\d*$/);
delete process.env.VAPID_PRIVATE_KEY;
const express=createRequire(new URL("../../settle-now-backend/package.json",import.meta.url))("express");
app.use(express.static(fileURLToPath(new URL("./dist",import.meta.url))));
const server=app.listen(0,"127.0.0.1");
await new Promise(resolve=>server.once("listening",resolve));
const url="http://127.0.0.1:"+server.address().port;
let browser;
const errors=[];
const text=(p,t)=>p.getByText(t,{exact:true}).first();
const click=(p,t)=>text(p,t).click();
const button=(p,name)=>p.getByRole("button",{name,exact:true});
const suffix=String(Date.now()).slice(-6);
async function signup(name,model) {
  const p=await browser.newPage({...devices[model],permissions:[]});
  p.on("pageerror",error=>errors.push(error.message));
  p.setDefaultTimeout(12000);
  await p.goto(url);
  await click(p,"Create account");
  await p.fill("#auth-name",name+suffix);
  await p.fill("#auth-password","local sample 123");
  await p.click("form button[type=submit]");
  await click(p,"Continue");
  await text(p,"Your Ledgers").waitFor();
  await p.evaluate(async()=>{await navigator.serviceWorker.ready;});
  return p;
}
try {
  browser=await chromium.launch({channel:process.env.BROWSER_CHANNEL || undefined});
  const a=await signup("Ada","Pixel 5");
  await a.context().grantPermissions([]);
  assert.equal(await a.evaluate(()=>Notification.permission),"denied");
  await click(a,"Enable alerts");
  await a.getByText(/Alerts are blocked/).waitFor();
  if (process.env.TEST_UPI) {
    await click(a,"Profile settings");
    await a.getByPlaceholder("name@bank").fill("mock.house@demo");
    await click(a,"Save UPI ID");
    await text(a,"UPI ID saved.").waitFor();
    await button(a,"Close profile").click();
  }
  await click(a,"Create New Ledger");
  await a.getByPlaceholder("Ledger name").fill("Elm House");
  await click(a,"Create & Enter");
  const code=await a.locator("header .font-mono").innerText();
  const others=[];
  for(const name of ["Ben","Cat","Dan","Eve"]){
    const p=await signup(name,name==="Ben"?"iPhone 13":"Pixel 5");
    await click(p,"Join Existing Ledger");
    await p.getByPlaceholder("Invite code").fill(code);
    await click(p,"Join & Enter");
    await button(p,"Record an expense").waitFor();
    others.push(p);
  }
  const [b]=others;
  await a.getByText(/5 members/i).waitFor();
  await button(a,"Record an expense").click();
  for(const n of "500") await click(a,n);
  await click(a,"Split this");
  assert.equal(await a.getByText("₹100",{exact:true}).count(),5);
  await click(a,"Record ₹500");
  await click(a,"Milk");
  // Simulate a lost acknowledgement after the database committed.
  let committedId;
  await a.route("**/expenses",async route=>{
    const result=await route.fetch();
    committedId=(await result.json()).expense_id;
    await route.abort("failed");
  },{times:1});
  await click(a,"Save expense");
  await a.getByText(/Save unconfirmed/).waitFor();
  const expense=a.waitForResponse(r=>r.url().endsWith("/expenses"));
  await click(a,"Save expense");
  const response=await expense;
  const id=(await response.json()).expense_id;
  assert.ok(id && committedId===id);
  const room=response.url().split("/").at(-2);
  for(const p of others) await text(p,"You owe ₹100").waitFor();
  console.log("Five browser contexts agreed on the expense with alerts denied");
  // Replace the browser push API and the push provider. No external subscription or send.
  const simulation=others[3];
  await simulation.addInitScript(()=>{
    Object.defineProperty(Notification,"permission",{get:()=>"granted"});
    Notification.requestPermission=async()=>"granted";
    let active=null;
    PushManager.prototype.getSubscription=async()=>active;
    PushManager.prototype.subscribe=async({applicationServerKey})=>{
      if(applicationServerKey.length!==65)throw Error("invalid applicationServerKey");
      active={endpoint:"https://fcm.googleapis.com/fcm/send/local-mock",toJSON(){return {endpoint:this.endpoint};},
        unsubscribe:async()=>{active=null;return true;}};
      return active;
    };
  });
  let enabled=false,attempts=0;
  await simulation.route("**/api/push/*",async route=>{
    const action=route.request().url().split("/").pop();
    const body=route.request().postDataJSON();
    if(action==="status")return route.fulfill({json:{key:"B"+"A".repeat(86),enabled,cron:true}});
    assert.ok(body.endpoint.endsWith("local-mock"));
    if(action==="test"){assert.ok(enabled);attempts++;}
    else enabled=action==="enable";
    await route.fulfill({status:action==="test"?202:204});
  });
  await simulation.goto(url);
  await button(simulation,"Enable alerts").waitFor();
  await simulation.getByRole("button",{name:/Inbox/}).click();
  const panel=simulation.locator("dialog[open]");
  await panel.getByText("Settings",{exact:true}).click();
  await panel.getByText("Alerts are off.").waitFor();
  await panel.getByText("Enable alerts").click();
  await panel.getByText("Send test").click();
  await panel.getByText(/Test accepted/).waitFor();
  assert.equal(attempts,1);
  await panel.getByText("Turn off alerts").click();
  await panel.getByText("Alerts are off.").waitFor();
  assert.equal(enabled,false);
  await simulation.goto(url+"/?room="+room+"&entry="+id);
  await simulation.locator(".entry-focus").waitFor();
  console.log("Device opt-in, isolated test and opt-out passed with simulated push");
  await b.goto(url);
  await b.getByRole("button",{name:/Inbox [1-9]/}).click();
  const inbox=b.locator('dialog[open]');
  await inbox.getByText("A shared expense was recorded").waitFor();
  await inbox.getByText("Settings",{exact:true}).click();
  await inbox.getByLabel("Quiet hours").check();
  await inbox.getByLabel("Elm House").check();
  await inbox.getByText("Save preferences").click();
  await inbox.getByText("Preferences saved across your devices.").waitFor();
  await inbox.getByText("Back to inbox").click();
  await inbox.getByText("Mark all read").click();
  await inbox.getByText("Mark all read").waitFor({state:"hidden"});
  await inbox.getByText("A shared expense was recorded").click();
  await b.locator(".entry-focus").waitFor();
  console.log("Private inbox, alert settings, unread badge and expense navigation passed");
  if(process.env.TEST_UPI){
    const open=async (p,amount)=>{
      await button(p,"Settlement status").click();
      await click(p,"Pay via UPI");
      const field=p.getByLabel("Pay in rupees");
      await field.fill("101");
      assert.ok(await button(p,"Review payment").isDisabled());
      await field.fill(amount);
      await click(p,"Review payment");
    };
    // Prevent every external navigation. Never dispatch a real payment URI.
    for(const p of [b,others[1]]){
      await p.evaluate(()=>{
        document.addEventListener("click",event=>{
          if(event.target.closest("a")) event.preventDefault();
        },true);
        Object.defineProperty(navigator,"clipboard",{value:{writeText:async value=>{window.copied=value;}}});
      });
      await open(p,"40");
      const link=p.getByRole("link",{name:p===b?"Open Google Pay":"Open UPI app"});
      const href=await link.getAttribute("href");
      assert.ok(href.startsWith(p===b?"gpay://upi/pay?":"upi://pay?"));
      const params=new URL(href).searchParams;
      assert.equal(params.get("pa"),"mock.house@demo");
      assert.equal(params.get("pn"),"Ada"+suffix);
      assert.equal(params.get("am"),"40.00");
      assert.equal(params.get("cu"),"INR");
      assert.match(params.get("tr"),/^SN[0-9a-f]{32}$/);
      await link.click();
      await p.getByText(/If no app opens/).waitFor();
      await click(p,"Copy UPI ID");
      assert.equal(await p.evaluate(()=>window.copied),"mock.house@demo");
      await click(p,"Copy Amount");
      assert.equal(await p.evaluate(()=>window.copied),"40.00");
      await click(p,"Show UPI QR");
      await p.locator("dialog svg").first().waitFor();
      await click(p,"Cancel without claiming");
      await button(p,"Close settlement").click();
      await text(p,"You owe ₹100").waitFor();
      assert.equal(await p.evaluate(()=>JSON.stringify(localStorage).includes("mock.house@demo")),false);
    }
    for(const [paid,prior,after] of [["40","100","60"],["60","60","0"]]){
      await open(b,paid);
      await click(b,"I've paid");
      await text(b.getByRole("dialog"),"Awaiting confirmation").waitFor();
      await button(b,"Close settlement").click();
      await text(b,"You owe ₹"+prior).waitFor();
      await click(a,"Review payment");
      await click(a,"Confirm receipt");
      await button(a,"Close settlement").click();
      await text(b,after==="0"?"Perfectly settled":"You owe ₹"+after).waitFor();
    }
    console.log("Simulated Android and iOS links, fallback controls, cancellation, UPI claims and receipts passed");
  } else {
  const pay=async()=>{
    await button(b,"Settlement status").click();
    await click(b.getByRole("dialog"),"Ada"+suffix);
  };
  await pay();
  await click(b,"Some cleared");
  for(const n of "40") await button(b.getByRole("dialog"),n).click();
  await button(b,"Confirm payment").click();
  await text(b,"Still pending").waitFor();
  await text(b.getByRole("dialog"),"₹60").waitFor();
  await click(b,"Done");
  await pay();
  await click(b,"Cleared");
  await b.getByText(/Fully settled with/).waitFor();
  await click(b,"Done");
  await text(b,"Perfectly settled").waitFor();
  }
  await a.locator("main").getByText(/Payment recorded/).nth(1).waitFor();
  await b.goto(url+"/?room="+room+"&entry="+id);
  await b.locator(".entry-focus").waitFor();
  assert.equal(await b.locator("main").getByText(/Payment recorded/).count(),2);
  for(const p of others.slice(1)) await text(p,"You owe ₹100").waitFor();
  assert.deepEqual(errors,[]);
  assert.equal(await b.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  assert.equal(await b.evaluate(async()=> (await caches.keys()).length>0 && !(await Promise.all((await caches.keys()).map(async k=>(await (await caches.open(k)).keys()).some(r=>r.url.includes("/api/"))))).some(Boolean)),true);
  await b.context().setOffline(true);
  await b.reload({waitUntil:"domcontentloaded"});
  await b.getByText(/Offline/).first().waitFor();
  console.log("Partial, full, deep link, history, layout and offline checks passed");
} finally {
  await browser?.close();
  server.close();
  await getPool().end();
}