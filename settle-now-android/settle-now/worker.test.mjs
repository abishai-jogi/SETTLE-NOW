import {paymentLinks} from "./src/lib/upi.js";
// Exercise the production service worker with synthetic push and notification events.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";
import {randomUUID} from "node:crypto";
const read=file=>readFileSync(new URL("./dist/"+file,import.meta.url));
const manifest=JSON.parse(read("manifest.webmanifest"));
assert.equal(manifest.display,"standalone");
assert.equal(manifest.start_url,"/");
for(const icon of manifest.icons){
  const image=read(icon.src.slice(1));
  assert.equal(image.readUInt32BE(16)+"x"+image.readUInt32BE(20),icon.sizes);
}
const events={},shown=[],links=[],updates=[];
const origin="https://example.test";
vm.runInNewContext(read("sw.js").toString(),{
  URL,URLSearchParams,location:{origin},self:{
    addEventListener:(event,fn)=>{events[event]=fn;},
    registration:{showNotification:async(title,options)=>shown.push({title,...options})},
    clients:{matchAll:async()=>[{postMessage:data=>updates.push(data)}],openWindow:async url=>links.push(url)}
  }
});
const room=randomUUID(),entry=randomUUID();
let pending;
const waitUntil=promise=>{pending=promise;};
for(const kind of ["expense","edited","removed","restored","claimed","payment","partial","cleared","reminder","joined","cancelled","declined","voided"]){
  events.push({waitUntil,data:{json:()=>({kind,tag:kind+":"+entry,room,entry,amount:500,name:"Example",url:"https://other.test"})}});
  await pending;
  assert.equal(shown.at(-1).title,"Settle Now");
  assert.equal(updates.at(-1).room,room);
  assert.equal(updates.at(-1).type,"inbox-changed");
  assert.doesNotMatch(shown.at(-1).body,/Example|500|₹/);
  events.notificationclick({waitUntil,notification:{...shown.at(-1),close(){}}});
  await pending;
  assert.equal(links.at(-1),origin+"/?room="+room+"&entry="+entry);
}
assert.equal(shown.length,13);
events.push({waitUntil,data:{json:()=>({kind:"expense",room:"invalid",entry})}});
await pending;
assert.equal(shown.length,13);
events.push({waitUntil,data:{json:()=>({kind:"test"})}});
await pending;
assert.match(shown.at(-1).body,/Test alert/);
for(const path of ["/api/rooms","/api/health","/api/push/status"]) {
  events.fetch({request:new Request(origin+path),respondWith(){assert.fail("API cached");}});
}
console.log("Manifest, icon sizes, API bypass, thirteen synthetic push types and click targets passed");

const uri=paymentLinks({name:"A & B / घर",vpa:"fake.test@demo"},1234,randomUUID());
assert.ok(uri.upi.includes("A%20%26%20B%20%2F%20"));
assert.equal(new URL(uri.google).searchParams.get("pn"),"A & B / घर");
assert.equal(new URL(uri.upi).searchParams.get("am"),"12.34");
assert.throws(()=>paymentLinks({},-5,randomUUID()));
console.log("UPI special characters, Unicode, paise and invalid amount checks passed");
