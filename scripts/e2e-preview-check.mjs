// Creates four test accounts. Use only on a disposable preview database.
import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";

const base = (process.argv[2] || "http://localhost:4000") + "/api";
async function request(path, token, body, method = body ? "POST" : "GET", status = 200) {
  const response = await fetch(base + path, {
    method, headers: { "Content-Type": "application/json", ...(token && { Authorization: "Bearer " + token }) },
    body: JSON.stringify(body)
  });
  const data = await response.json().catch(() => ({}));
  assert.equal(response.status, status, path + " " + (data.error || response.status));
  return data;
}
assert.equal((await request("/health")).ok, true);
const accounts = [];
for (const name of ["Alice","Bob","Carol","Dave"]) {
  accounts.push(await request("/auth/signup", null, { name: name + uuid(), password: uuid() }));
}
const [a,b,c,d] = accounts.map(account => account.user.id);
const [alice,bob,carol,dave] = accounts.map(account => account.token);
const { ledger } = await request("/rooms/create", alice, { name: "E2E" });
const room = "/rooms/" + ledger.id;
for (const token of [bob,carol,dave]) {
  await request("/rooms/join", token, { invite_code: ledger.invite_code });
}
assert.equal((await request(room, alice)).members.length, 4);
async function expense(token, paid_by, amount_paise, split_type, participant_ids, shares, status) {
  return request(room + "/expenses", token, {
    expense_id:uuid(), paid_by, amount_paise, split_type, participant_ids, shares
  }, "POST", status);
}
await expense(alice,a,240000,"EQUAL",[a,b,c,d]);
await expense(bob,b,50000,"EXACT",[a,b],[{user_id:a,amount_paise:30000},{user_id:b,amount_paise:20000}]);
await expense(carol,c,9900,"PERCENT",[c,d],[c,d].map(user_id=>({user_id,percent:50})));
await expense(dave,d,10000,"SHARES",[a,b,c,d],[a,b,c,d].map(user_id=>({user_id,weight:user_id===b?2:1})));
const invalid = await expense(alice,a,10000,"EXACT",[a,b],[{user_id:a,amount_paise:6000},{user_id:b,amount_paise:3999}],422);
assert.equal(invalid.error,"EXACT_SUM_MISMATCH");
const balances = await request(room+"/balances", alice);
assert.equal(balances.summary.expense_count,4);
assert.equal(Object.values(balances.nets).reduce((a,b)=>a+b,0),0);
const payments = room + "/settlements";
const { settlement_id } = await request(payments, bob, {
  settlement_id:uuid(),from_user:b,to_user:a,amount_paise:25000,status:"PENDING",method:"CASH"
});
const payment = payments + "/" + settlement_id;
for (const status of ["COMPLETED","VOID"]) {
  assert.equal((await request(payment,bob,{status},"PATCH")).status,status);
}
assert.equal((await request(payment,bob,undefined,"DELETE")).status,"VOID");
assert.deepEqual((await request(room+"/balances",alice)).nets,balances.nets);
for (const token of [alice,bob,carol,dave]) await request("/auth/logout",token,{},"POST",204);
console.log("Four-member preview checks passed");
