import assert from "node:assert/strict";
import { groupMonths, monthlyCsv } from "./src/lib/monthlyExport.js";

const members = [{id:"a",name:"  =1+1",upiId:"secret@upi"},{id:"b",name:"B, \"Bee\""}];
const midnight = new Date(2026,0,1).getTime();
const bill = {payerId:"a",timestamp:midnight-1,description:'Milk, "दूध"',amount_paise:101,
  shares_paise:[{user_id:"a",share_paise:51},{user_id:"b",share_paise:50}]};
const payment = {fromUserId:"b",toUserId:"a",timestamp:midnight,amount_paise:50,note:"private"};
const months = groupMonths([bill],["COMPLETED","PENDING","VOID"].map(status=>({...payment,status})));
assert.equal(months.size,2);
assert.equal(months.get("2026-01").length,1);
const december=monthlyCsv(months.get("2025-12"),members);
assert.ok(december.startsWith("\uFEFF"));
assert.ok(december.includes('"Milk, ""दूध""","1.01","","0.51","0.50"'));
assert.ok(december.includes('"\'  =1+1"'));
const january=monthlyCsv(months.get("2026-01"),members);
assert.ok(january.includes('"Payment","B, ""Bee"""'));
assert.ok(january.includes('"0.50"'));
assert.doesNotMatch(january,/secret|private|Milk/);
assert.ok(monthlyCsv([{...bill,description:"\n@formula"}],members).includes('"\' @formula"'));
assert.throws(()=>monthlyCsv([bill],members.slice(0,1)),/Incomplete split/);
console.log("Statement month boundaries, paise, escaping, privacy, incomplete shares and payment status passed");
