import assert from "node:assert/strict";
import { spending, suggestions } from "./src/lib/household.js";
const monday = new Date(2026,11,28).getTime();
const entries=[
  {description:"Rent",timestamp:monday-1,payerId:"a",amount_paise:20000},
  {description:"  rent ",timestamp:monday,payerId:"a",amount_paise:10001},
  {description:"Milk",timestamp:monday+1,payerId:"b",amount_paise:10000},
  {description:"Power",timestamp:monday+2,payerId:"b",amount_paise:993},
  {description:"",timestamp:monday+3,payerId:"a",amount:2},
];
assert.deepEqual(suggestions([]),["Curd","Curries","Milk"]);
assert.deepEqual(suggestions(entries),["rent","Power","Milk"]);
assert.deepEqual(suggestions(entries.slice(2)),["Power","Milk","Curd"]);
const members=[{id:"a"},{id:"b",former:true}];
const now=new Date(2027,0,3,22);
const weekly=spending(entries,members,true,now);
assert.equal(weekly.start.getTime(),monday);
assert.equal(weekly.groupTotal,211.94);
assert.equal(weekly.totals[0].id,"b");
assert.equal(spending(entries,members,false,now).groupTotal,411.94);
assert.equal(spending(entries,members,true,new Date(2027,0,4)).groupTotal,0);
console.log("Suggestions, case folding, history fallback, paise, prior member and year-boundary weekly totals passed");
