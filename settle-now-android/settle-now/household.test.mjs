// Run from the repository root against a disposable, local PostgreSQL fixture only.
import {chromium,devices} from "playwright";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import app from "../../settle-now-backend/src/app.js";
import {getPool,query} from "../../settle-now-backend/src/db.js";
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
  const context=await browser.newContext({...devices[model],permissions:[]});
  const p=await context.newPage();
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
  const idle=await b.waitForResponse(r=>r.url().endsWith("/snapshot") && r.status()===204);
  assert.ok(idle.headers()["x-ledger-version"]);
  const checks=[];
  b.on("request",req=>{if(req.url().endsWith("/snapshot"))checks.push(req.url());});
  // Simulate app backgrounding without disrupting the other four browsers.
  await b.evaluate(()=>{
    Object.defineProperty(document,"hidden",{value:true,configurable:true});
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await b.waitForTimeout(3250);
  assert.equal(checks.length,0);
  const resumed=b.waitForResponse(r=>r.url().endsWith("/snapshot"),{timeout:2000});
  await b.evaluate(()=>{
    delete document.hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  assert.equal((await resumed).status(),204);
  const pushed=b.waitForResponse(r=>r.url().endsWith("/snapshot"),{timeout:2000});
  await b.evaluate(room=>navigator.serviceWorker.dispatchEvent(
    new MessageEvent("message",{data:{type:"inbox-changed",room}})),room);
  assert.equal((await pushed).status(),204);
  const sibling=await b.context().newPage();
  await sibling.goto(url+"/icon-192.png");
  const repaired=b.waitForResponse(r=>r.url().endsWith("/snapshot") && r.status()===200,{timeout:5000});
  await sibling.evaluate(()=>{
    const key=Object.keys(localStorage).find(k=>k.endsWith(".bills.v3"));
    localStorage.setItem(key,"[]");
  });
  await sibling.close();
  await b.bringToFront();
  await repaired;
  await text(b,"You owe ₹100").waitFor();
  assert.ok(await b.evaluate(id=>JSON.parse(localStorage.getItem(
    Object.keys(localStorage).find(k=>k.endsWith(".bills.v3")))).some(item=>item.id===id),id));
  console.log("A sibling tab changed cached bills and the open room recovered its expense");
  console.log("Unchanged ledger returned 204, hidden room made no requests, resume and push refreshed immediately");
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
          const link=event.target.closest("a");
          if(link && !(link.href.startsWith("blob:"+location.origin+"/") &&
            /^SettleNow-\d{4}-\d{2}\.csv$/.test(link.download))) event.preventDefault();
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
  const bubble=p=>p.locator("#entry-"+id+" button[aria-pressed]");
  await bubble(a).click();
  await button(a,"Edit").click();
  assert.equal(await a.locator("#expense-purpose").inputValue(),"Milk");
  assert.ok(await button(a,"Save changes").isDisabled());
  await click(a,"Edit amount");
  for(let i=0;i<3;i++)await button(a,"Backspace").click();
  for(const n of "600")await button(a,n).click();
  await click(a,"Split this");
  await click(a,"Review ₹600");
  await click(a,"Curd");
  await click(a,"Save changes");
  await text(b,"You owe ₹20").waitFor();
  await text(others[1],"You owe ₹120").waitFor();
  assert.equal(await b.locator("main").getByText(/Payment recorded/).count(),2);
  await bubble(b).click();
  assert.equal(await button(b,"Edit").count(),0);
  await click(b,"Edited · History");
  const historyPanel=b.getByRole("dialog",{name:"Expense history"});
  await text(historyPanel,"Original expense").waitFor();
  for(const value of ["Curd","Milk","₹500","₹600"])await text(historyPanel,value).waitFor();
  await historyPanel.locator("summary").first().click();
  assert.equal(await text(historyPanel,"₹120").isVisible(),true);
  assert.equal(await historyPanel.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  if(process.env.EDIT_PREVIEW)await b.screenshot({path:process.env.EDIT_PREVIEW,scale:"css"});
  await button(historyPanel,"Close").click();
  console.log("Payer-only edit, revised balances, unchanged payment history and before/after split passed");
  for (const page of [b, others[1]]) {
    await button(page,"Search expenses").click();
    const panel=page.getByRole("dialog",{name:"Search expenses"});
    await text(panel,"1 expense").waitFor();
    const field=panel.getByLabel("Item or payer");
    await field.fill("Milk");
    await text(panel,"No matching expenses").waitFor();
    await field.fill("ada curD");
    await panel.getByLabel("Amount (₹)").fill("500");
    await text(panel,"No matching expenses").waitFor();
    await panel.getByLabel("Amount (₹)").fill("600");
    const day=await page.evaluate(id=>{
      const key=Object.keys(localStorage).find(k=>k.endsWith("bills.v3"));
      const d=new Date(JSON.parse(localStorage.getItem(key)).find(x=>x.id===id).timestamp);
      return [d.getFullYear(),d.getMonth()+1,d.getDate()].map(n=>String(n).padStart(2,"0")).join("-");
    },id);
    await panel.getByLabel("Date",{exact:true}).fill("2000-01-01");
    await text(panel,"No matching expenses").waitFor();
    await panel.getByLabel("Date",{exact:true}).fill(day);
    await text(panel,"Curd").waitFor();
    assert.ok(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth));
    if(page===b && process.env.SEARCH_PREVIEW)await page.screenshot({path:process.env.SEARCH_PREVIEW,scale:"css"});
    await button(panel,"Clear all").click();
    assert.equal(await field.inputValue(),"");
    await click(panel,"Curd");
    await panel.waitFor({state:"hidden"});
    await page.locator("#entry-"+id+".entry-focus").waitFor();
  }
  console.log("Expense filters, latest revision, clear and chat jump passed on both mobile layouts");
  for (const page of [b, others[1]]) {
    await page.getByTitle("View monthly totals").click();
    const downloadButton=button(page,"Download CSV");
    await downloadButton.scrollIntoViewIfNeeded();
    if(page===b && process.env.EXPORT_PREVIEW)await page.screenshot({path:process.env.EXPORT_PREVIEW,scale:"css",animations:"disabled"});
    const pending=page.waitForEvent("download");
    await downloadButton.click();
    const file=await pending;
    assert.equal(file.suggestedFilename(),"SettleNow-"+await page.getByLabel("Statement month").inputValue()+".csv");
    const csv=await readFile(await file.path(),"utf8");
    assert.ok(csv.includes('"Curd","600.00"'));
    assert.equal(csv.split('"120.00"').length-1,5);
    assert.equal(csv.split('"Payment"').length-1,2);
    assert.ok(!csv.includes(code) && !csv.includes("Milk") && !csv.includes(room) && !csv.includes("mock.house@demo"));
    await button(page,"Back to chat").click();
    await text(page,page===b?"You owe ₹20":"You owe ₹120").waitFor();
  }
  console.log("Downloaded monthly CSV, revised expense, individual shares and two payments passed");
  await a.getByTitle("View monthly totals").click();
  await button(a,"Add monthly").click();
  await a.getByLabel("Expense to repeat").selectOption(id);
  await a.getByLabel("Day of the month (IST)").selectOption("1");
  await button(a,"Schedule monthly").click();
  await a.getByText(/Next review/).waitFor();
  await button(a,"Back to chat").click();
  assert.equal(await a.getByText(/monthly bill due/).count(),0);
  await query("UPDATE recurring_expenses SET next_month='2024-02-01' WHERE source_id=$1",[id]);
  await query("UPDATE rooms SET updated_at=updated_at+1 WHERE id=$1",[room]);
  await click(a,"1 monthly bill due · Review");
  await a.getByText(/Due for review/).waitFor();
  if(process.env.REPEAT_PREVIEW) await a.screenshot({path:process.env.REPEAT_PREVIEW,scale:"css",animations:"disabled"});
  await button(a,"Review bill").click();
  await button(a,"Cancel").click();
  await button(a,"Review bill").click();
  await click(a,"Review ₹600");
  await button(a,"Record this month").click();
  await a.getByText(/Next review/).waitFor();
  await text(b,"You owe ₹140").waitFor();
  await text(others[1],"You owe ₹240").waitFor();
  await button(a,"Stop").click();
  await button(a,"Stop repeating").click();
  await a.getByText(/Next review/).waitFor({state:"hidden"});
  assert.equal(await b.locator("main").getByText("₹600",{exact:true}).count(),2);
  console.log("Monthly schedule, due review, cancel, posting, synced balances and stop passed");
  await button(a,"Back to chat").click();
  await bubble(a).click();
  await button(a,"Delete").click();
  await button(a,"Delete expense").click();
  await button(a,"Undo").waitFor();
  await text(b,"You owe ₹20").waitFor();
  assert.equal(await b.locator("main").getByText(/Payment recorded/).count(),2);
  await button(a,"Undo").click();
  await text(b,"You owe ₹140").waitFor();
  await bubble(a).click();
  await click(a,"Edited · History");
  await text(a,"Restored").waitFor();
  await text(a,"Deleted").waitFor();
  await button(a.getByRole("dialog"),"Close").click();
  await a.getByTitle("View monthly totals").click();
  await button(a,"This week").click();
  await text(a,"Weekly Totals").waitFor();
  await text(a.locator("header"),"₹1,200").waitFor();
  if(process.env.WEEK_PREVIEW)await a.screenshot({path:process.env.WEEK_PREVIEW,scale:"css",animations:"disabled"});
  await button(a,"Room settings").click();
  const settings=a.getByRole("dialog",{name:"Room settings"});
  await settings.getByLabel("Room name").fill("Maple House");
  await button(settings,"Rename").click();
  await text(b,"Maple House").waitFor();
  await button(settings,"Regenerate").click();
  await button(settings,"Change code").click();
  await text(settings,"Invite code changed.").waitFor();
  await b.locator("header .font-mono").getByText(code,{exact:true}).waitFor({state:"hidden"});
  assert.notEqual(await b.locator("header .font-mono").innerText(),code);
  if(process.env.ROOM_PREVIEW)await a.screenshot({path:process.env.ROOM_PREVIEW,scale:"css",animations:"disabled"});
  await button(settings,"Remove").first().click();
  await button(settings,"Confirm removal").click();
  await settings.getByText(/Settle all balances/).waitFor();
  await button(settings,"Close").click();
  await b.getByTitle("View monthly totals").click();
  await button(b,"Room settings").click();
  assert.equal(await button(b,"Regenerate").count(),0);
  await button(b,"Leave room").click();
  await button(b,"Confirm leave").click();
  await b.getByText(/Settle all balances/).waitFor();
  await button(b.getByRole("dialog"),"Close").click();
  await button(b,"Back to chat").click();
  console.log("Undo history, preserved payments, weekly totals, room rename, code replacement and unsettled leave/removal passed");
  const [host,guest,third]=others.slice(1);
  for(const p of [host,guest,third])await button(p,"Back to ledgers").click();
  await click(host,"Create New Ledger");
  await host.getByPlaceholder("Ledger name").fill("Oak House");
  await click(host,"Create & Enter");
  await text(host,"Oak House").waitFor();
  const secondCode=await host.locator("header .font-mono").innerText();
  for(const p of [guest,third]){
    await click(p,"Join Existing Ledger");
    await p.getByPlaceholder("Invite code").fill(secondCode);
    await click(p,"Join & Enter");
    await text(p,"Oak House").waitFor();
  }
  await host.getByText(/3 members/i).waitFor();
  await host.getByTitle("View monthly totals").click();
  await button(host,"Room settings").click();
  const roomPanel=host.getByRole("dialog",{name:"Room settings"});
  await roomPanel.getByText("Eve"+suffix,{exact:true}).locator("..").getByRole("button",{name:"Remove"}).click();
  await button(roomPanel,"Confirm removal").click();
  await text(third,"Your Ledgers").waitFor();
  await guest.getByText(/2 members/i).waitFor();
  await button(roomPanel,"Leave room").click();
  await roomPanel.getByLabel("New owner").selectOption({label:"Dan"+suffix});
  await button(roomPanel,"Confirm leave").click();
  await text(host,"Your Ledgers").waitFor();
  await guest.getByText(/1 member/i).waitFor();
  await guest.getByTitle("View monthly totals").click();
  await button(guest,"Room settings").click();
  await button(guest,"Regenerate").waitFor();
  await button(guest.getByRole("dialog"),"Close").click();
  await button(guest,"Back to chat").click();
  for(let i=0;i<2;i++){
    await button(guest,"Record an expense").click();
    await click(guest,"8");
    await click(guest,"Split this");
    await click(guest,"Record ₹8");
    if(i===0)await guest.locator("#expense-purpose").fill("Water");
    else await click(guest,"Water");
    assert.equal(await guest.locator("#expense-purpose").inputValue(),"Water");
    await click(guest,"Save expense");
    await guest.locator("main button[aria-pressed]").nth(i).waitFor();
  }
  console.log("Settled removal, live access revocation, owner handoff and learned custom item passed");
  assert.deepEqual(errors,[]);
  assert.equal(await b.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  assert.equal(await b.evaluate(async()=> (await caches.keys()).length>0 && !(await Promise.all((await caches.keys()).map(async k=>(await (await caches.open(k)).keys()).some(r=>r.url.includes("/api/"))))).some(Boolean)),true);
  await b.context().setOffline(true);
  await b.getByText(/Offline/).first().waitFor();
  await button(b,"Search expenses").click();
  await b.getByRole("dialog").getByText("Curd",{exact:true}).first().waitFor();
  await b.reload({waitUntil:"domcontentloaded"});
  await b.getByText(/Offline/).first().waitFor();
  console.log("Partial, full, deep link, history, layout and offline checks passed");
} finally {
  await browser?.close();
  server.close();
  await getPool().end();
}
