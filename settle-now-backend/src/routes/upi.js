import { Router } from "express";
import { query, withTransaction } from "../db.js";
import { afterCommit, recordRoomChange, replay } from "../delivery.js";
import { outstandingPaise, hasClaim } from "../lib/outstanding.js";

const router = Router();
const uuid = value => typeof value==="string" && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const endpoint = handler => async (req,res,next) => {
  try { res.json(await handler(req)); }
  catch (err) {
    if (err.reason) return res.status(err.status).json({error:err.reason});
    if (["23505","duplicate"].includes(err.code)) return res.status(409).json({error:"reference_conflict"});
    next(err);
  }
};
function fail(status,reason) { throw Object.assign(new Error(),{status,reason}); }
function check(value) {
  if (!uuid(value)) fail(400,"invalid_reference");
}

router.get("/me/upi",endpoint(async ({user})=>{
  const result=await query("SELECT vpa FROM upi_profiles WHERE user_id=$1",[user.id]);
  return {vpa:result.rows[0]?.vpa || ""};
}));
router.put("/me/upi",endpoint(async ({user,body})=>{
  if (typeof body?.vpa!=="string") fail(422,"invalid_upi");
  const vpa=body.vpa.trim();
  if (!vpa) await query("DELETE FROM upi_profiles WHERE user_id=$1",[user.id]);
  else {
    if (vpa.length>100 || !/^[a-z0-9][a-z0-9._-]*[a-z0-9]@[a-z][a-z0-9]{1,63}$/i.test(vpa))
      fail(422,"invalid_upi");
    await query(`INSERT INTO upi_profiles(user_id,vpa) VALUES($1,$2)
      ON CONFLICT(user_id) DO UPDATE SET vpa=$2,revision=gen_random_uuid()
      WHERE upi_profiles.vpa<>$2`,[user.id,vpa]);
  }
  return {vpa};
}));

// The account middleware checks membership first. Recheck both parties under the room lock.
async function pair(client,room,payer,recipient) {
  const result=await client.query(`SELECT r.id FROM rooms r
    JOIN room_members a ON a.room_id=r.id AND a.user_id=$2 AND NOT a.is_deleted
    JOIN room_members b ON b.room_id=r.id AND b.user_id=$3 AND NOT b.is_deleted
    WHERE r.id=$1 AND NOT r.is_deleted AND a.user_id<>b.user_id FOR UPDATE OF r`,
    [room,payer,recipient]);
  if (!result.rowCount) fail(403,"membership_required");
}

router.get("/rooms/:id/upi/:recipient",endpoint(async ({user,params:{id,recipient}})=>{
  check(recipient);
  return withTransaction(async client=>{
    await pair(client,id,user.id,recipient);
    const due=await outstandingPaise(client,id,user.id,recipient);
    if (due<=0) fail(403,"no_debt");
    if (await hasClaim(client,id,user.id,recipient)) fail(409,"awaiting_confirmation");
    const profile=await client.query(`SELECT u.name,p.vpa,p.revision FROM upi_profiles p
      JOIN users u ON p.user_id=u.id WHERE u.id=$1 AND NOT u.is_deleted`,[recipient]);
    return {due,profile:profile.rows[0] || null};
  });
}));

router.post("/rooms/:id/claims",endpoint(async ({user,params:{id},body})=>{
  const {reference,recipient,amountPaise,revision}=body || {};
  check(reference); check(recipient); check(revision);
  if (!Number.isSafeInteger(amountPaise) || amountPaise<1 || amountPaise>99999999999) fail(422,"invalid_amount");
  const payer=user.id;
  const result=await withTransaction(async client=>{
    await pair(client,id,payer,recipient);
    if (await replay(client,reference,["upi",id,payer,recipient,amountPaise,revision])) {
      const prior=await client.query("SELECT state FROM upi_claims WHERE id=$1",[reference]);
      return prior.rows[0];
    }
    if (await hasClaim(client,id,payer,recipient)) fail(409,"awaiting_confirmation");
    if (amountPaise>await outstandingPaise(client,id,payer,recipient)) fail(409,"balance_changed");
    if (!(await client.query("SELECT 1 FROM upi_profiles WHERE user_id=$1 AND revision=$2 FOR SHARE",
      [recipient,revision])).rowCount) fail(409,"profile_changed");
    await client.query(`INSERT INTO upi_claims(id,room_id,payer,recipient,amount_paise,created_at)
      VALUES($1,$2,$3,$4,$5,$6)`,[reference,id,payer,recipient,amountPaise,Date.now()]);
    await recordRoomChange(client,id,reference,"claimed",[recipient]);
    return {state:"WAITING"};
  });
  afterCommit();
  return result;
}));

router.patch("/rooms/:id/claims/:reference",endpoint(async ({params:{id,reference},user,body})=>{
  check(reference);
  const state=body?.state;
  if (!["CONFIRMED","DECLINED","CANCELLED"].includes(state)) fail(422,"invalid_action");
  await withTransaction(async client=>{
    const claim=(await client.query("SELECT * FROM upi_claims WHERE room_id=$1 AND id=$2 FOR UPDATE",
      [id,reference])).rows[0];
    if (!claim) fail(404,"claim_missing");
    const {payer,recipient}=claim;
    if (user.id!==(state==="CANCELLED"?payer:recipient)) fail(403,"forbidden");
    if (claim.state===state) return;
    if (claim.state!=="WAITING") fail(409,"already_resolved");
    await pair(client,id,payer,recipient);
    const now=Date.now();
    if (state==="CONFIRMED") {
      const amount=Number(claim.amount_paise);
      const left=await outstandingPaise(client,id,payer,recipient)-amount;
      if (left<0) fail(409,"balance_changed");
      await client.query(`INSERT INTO settlements
        (id,room_id,from_user,to_user,amount_cents,status,method,settled_at,created_by,created_at,updated_at,is_deleted)
        VALUES($1,$2,$3,$4,$5,'COMPLETED','UPI',$6,$3,$6,$6,false)`,[reference,id,payer,recipient,amount,now]);
      await recordRoomChange(client,id,reference,left?"partial":"cleared",[payer,recipient]);
    } else {
      await recordRoomChange(client,id,reference,state.toLowerCase(),[state==="DECLINED" ? payer : recipient]);
    }
    // A resolved request must no longer invite a second confirmation.
    await client.query(`WITH seen AS (
      UPDATE notifications SET read_at=now()
      WHERE room_id=$1 AND entry_id=$2 AND kind='claimed' AND read_at IS NULL
    ) DELETE FROM push_events WHERE room_id=$1 AND entry_id=$2 AND kind='claimed' AND claimed_at IS NULL`,[id,reference]);
    await client.query("UPDATE upi_claims SET state=$2,resolved_at=$3 WHERE id=$1",[reference,state,now]);
  });
  afterCommit();
  return {state};
}));

export async function openClaims(run,room,user) {
  const {rows}=await run(`SELECT id,payer,recipient,amount_paise,created_at FROM upi_claims
    WHERE room_id=$1 AND state='WAITING' AND $2 IN (payer,recipient) ORDER BY created_at`,[room,user]);
  return rows.map(row=>({id:row.id,payer:row.payer,recipient:row.recipient,amountPaise:Number(row.amount_paise),timestamp:Number(row.created_at)}));
}
export default router;
