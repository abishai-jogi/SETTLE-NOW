import assert from "node:assert/strict";
import { searchExpenses } from "./src/lib/expenseSearch.js";

const members = [{ id: "a", name: "Ana" }, { id: "b", name: "Ben" }];
const midnight = new Date(2026, 0, 3).getTime();
const bills = [
  { id:"1", payerId:"a", description:"Fresh milk", timestamp:midnight-1, amount_paise:10001 },
  { id:"2", payerId:"b", description:"Milk", timestamp:midnight, amount:100 },
  { id:"3", payerId:"a", description:"Rice", timestamp:midnight, amount_paise:10000 },
  { id:"4", fromUserId:"a", timestamp:midnight, amount_paise:10000 }
];
const ids = filters => searchExpenses(bills,members,filters).results.map(x=>x.bill.id);
assert.deepEqual(ids({}),["3","2","1"]);
assert.deepEqual(ids({query:"  mILk "}),["2","1"]);
assert.deepEqual(ids({query:"ana"}),["3","1"]);
assert.deepEqual(ids({amount:"100.0"}),["3","2"]);
assert.deepEqual(ids({query:"milk ana",date:"2026-01-02",amount:"100.01"}),["1"]);
assert.deepEqual(ids({query:"milk ana",date:"2026-01-03"}),[]);
assert.equal(searchExpenses(bills,members,{amount:"100.001"}).invalid,true);
assert.equal(bills[0].id,"1");
console.log("Search order, combined filters, local midnight, legacy amounts and paise passed");
