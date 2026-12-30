import { Router } from "express";
import { activeMembers } from "./roomSettings.js";
import { query, withTransaction } from "../db.js";
import { allocate } from "../lib/splitEngine.js";
import { afterCommit, recordRoomChange, replay } from "../delivery.js";

const router=Router();
const uuid=value=>typeof value==="string" && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const fail=(status,reason)=>{throw Object.assign(new Error(reason),{status,reason});};
const endpoint=fn=>async (req,res,next)=>{
  try {
    if(!uuid(req.params.expense))fail(400,"invalid_expense");
    res.json(await fn(req));
  } catch(err){
    if(err.reason)return res.status(err.status).json({error:err.reason});
    if(err.code==="duplicate")return res.status(409).json({error:"edit_conflict"});
    next(err);
  }
};

const path="/rooms/:id/expenses/:expense";
router.get(path+"/history",endpoint(async ({params:{id,expense},user})=>{
  const result=await query(`
    SELECT e.revision AS current, h.revision,h.editor,h.edited_at,h.previous,h.replacement
    FROM expenses e JOIN rooms r ON r.id=e.room_id AND NOT r.is_deleted
    JOIN room_members m ON m.room_id=r.id AND m.user_id=$3 AND NOT m.is_deleted
    LEFT JOIN expense_edits h ON h.expense_id=e.id
    WHERE e.room_id=$1 AND e.id=$2 AND NOT e.is_deleted ORDER BY h.revision DESC`,[id,expense,user.id]);
  if(!result.rowCount)fail(404,"expense_missing");
  return {revision:result.rows[0].current,edits:result.rows.filter(h=>h.revision!==null)};
}));

router.patch(path,endpoint(async ({params:{id,expense},body,user})=>{
  const {revision,request_id,description,amount_paise,participant_ids,split_type,shares}=body||{};
  if(!uuid(request_id)||!Number.isSafeInteger(revision)||revision<0 ||
     typeof description!=="string"||!description.trim()||description.length>500 ||
     (body.paid_by!==undefined && body.paid_by!==user.id))fail(422,"invalid_edit");
  const purposeOnly=amount_paise===undefined && participant_ids===undefined && shares===undefined && split_type===undefined;
  let allocation;
  if(!purposeOnly){
    if(!Number.isSafeInteger(amount_paise)||amount_paise<1||amount_paise>99999999999 ||
       !Array.isArray(participant_ids)||participant_ids.length>10||!participant_ids.every(uuid)||
       !["EQUAL","EXACT","SHARES"].includes(split_type))fail(422,"invalid_split");
    allocation=allocate({amountPaise:amount_paise,userIds:participant_ids,type:split_type,shares});
    if(!allocation.ok || allocation.shares.some(s=>!Number.isSafeInteger(s.share_paise)||s.share_paise<0) ||
       allocation.shares.reduce((sum,s)=>sum+s.share_paise,0)!==amount_paise)fail(422,"invalid_split");
    allocation.shares.sort((a,b)=>a.user_id<b.user_id?-1:a.user_id>b.user_id?1:0);
  }

  const changed=await withTransaction(async client=>{
    const lock=await client.query("SELECT id FROM rooms WHERE id=$1 AND NOT is_deleted FOR UPDATE",[id]);
    if(!lock.rowCount)fail(404,"room_not_found");
    const {rows:[bill]}=await client.query(
      "SELECT paid_by,revision,description,split_type,amount_cents FROM expenses WHERE room_id=$1 AND id=$2 AND NOT is_deleted FOR UPDATE",
      [id,expense]);
    if(!bill)fail(404,"expense_missing");
    if(user.id!==bill.paid_by)fail(403,"payer_only");
    const members=await client.query("SELECT user_id FROM room_members WHERE room_id=$1 AND NOT is_deleted",[id]);
    const active=new Set(members.rows.map(m=>m.user_id));
    if(!active.has(user.id)||participant_ids?.some(p=>!active.has(p)))fail(403,"membership_required");
    const fingerprint=["edit",id,expense,user.id,revision,description.trim(),amount_paise,split_type,allocation?.shares];
    if(await replay(client,request_id,fingerprint))return false;
    if(bill.revision!==revision)fail(409,"edit_conflict");

    const prior=await client.query(`SELECT user_id,share_cents FROM expense_participants
      WHERE expense_id=$1 AND NOT is_deleted ORDER BY user_id`,[expense]);
    const previous={description:bill.description,amount:Number(bill.amount_cents),type:bill.split_type,
      shares:prior.rows.map(p=>({user_id:p.user_id,share_paise:Number(p.share_cents)}))};
    const replacement={description:description.trim(),amount:amount_paise??previous.amount,
      type:split_type??previous.type,shares:allocation?.shares??previous.shares};
    if(JSON.stringify(previous)===JSON.stringify(replacement))fail(422,"unchanged");
    const amounts=list=>new Map(list.map(p=>[p.user_id,p.share_paise]));
    const before=amounts(previous.shares), after=amounts(replacement.shares);
    const others=[...new Set([...before.keys(),...after.keys()])].filter(p=>p!==user.id);
    const affected=others.filter(p=>(before.get(p)??0)!==(after.get(p)??0));
    if(affected.some(p=>!active.has(p)))fail(409,"former_member");
    if(affected.length){
      const pending=await client.query(`SELECT 1 FROM upi_claims WHERE room_id=$1 AND state='WAITING'
        AND ((payer=$2 AND recipient=ANY($3::uuid[])) OR (recipient=$2 AND payer=ANY($3::uuid[])))`,[id,user.id,affected]);
      if(pending.rowCount)fail(409,"awaiting_confirmation");
    }

    const now=Date.now();
    if(!purposeOnly){
      await client.query(`UPDATE expense_participants SET is_deleted=true,updated_at=$2
        WHERE expense_id=$1 AND NOT is_deleted AND NOT (user_id=ANY($3::uuid[]))`,[expense,now,[...after.keys()]]);
      await client.query(`INSERT INTO expense_participants(expense_id,user_id,share_cents,updated_at,is_deleted)
        SELECT $1,p.user_id,p.share_paise,$2,false FROM jsonb_to_recordset($3::jsonb) AS p(user_id uuid,share_paise bigint)
        ON CONFLICT(expense_id,user_id) DO UPDATE SET share_cents=excluded.share_cents,
        updated_at=excluded.updated_at,is_deleted=false`,[expense,now,JSON.stringify(replacement.shares)]);
    }
    await client.query(`UPDATE expenses SET description=$2,amount_cents=$3,split_type=$4,payer_participates=$5,
      updated_at=$6,revision=revision+1 WHERE id=$1`,[expense,replacement.description,replacement.amount,replacement.type,after.has(user.id),now]);
    await client.query(`INSERT INTO expense_edits(expense_id,revision,editor,edited_at,previous,replacement)
      VALUES($1,$2,$3,$4,$5,$6)`,[expense,revision+1,user.id,now,previous,replacement]);
    await recordRoomChange(client,id,expense,"edited",others,"edited:"+expense+":"+(revision+1));
    return true;
  });
  if(changed)afterCommit();
  return {ok:true,expense_id:expense,revision:revision+1,request_id};
}));
const undoWindow=60000;
export async function recentDeletes(run,room,user) {
  const rows=await run(`SELECT id,description,revision,updated_at FROM expenses
    WHERE room_id=$1 AND paid_by=$2 AND is_deleted AND updated_at>$3 ORDER BY updated_at DESC`,
    [room,user,Date.now()-undoWindow]);
  return rows.rows.map(row=>({id:row.id,description:row.description,revision:row.revision,
    remaining:Math.max(0,Number(row.updated_at)+undoWindow-Date.now())}));
}

router.patch(path+"/visibility",endpoint(async ({params:{id,expense},body,user})=>{
  const {action,revision}=body||{};
  if(!["delete","undo"].includes(action)||!Number.isSafeInteger(revision)||revision<0)fail(422,"invalid_change");
  const remove=action==="delete";
  await withTransaction(async client=>{
    const room=await client.query("SELECT id FROM rooms WHERE id=$1 AND NOT is_deleted FOR UPDATE",[id]);
    if(!room.rowCount)fail(404,"room_not_found");
    const {rows:[bill]}=await client.query("SELECT paid_by,revision,is_deleted,updated_at,description,amount_cents,split_type FROM expenses WHERE room_id=$1 AND id=$2 FOR UPDATE",[id,expense]);
    if(!bill)fail(404,"expense_missing");
    if(user.id!==bill.paid_by)fail(403,"payer_only");
    if(bill.revision!==revision || bill.is_deleted===remove)fail(409,"edit_conflict");
    const now=Date.now();
    if(!remove && now-Number(bill.updated_at)>=undoWindow)fail(409,"undo_expired");
    const parts=await client.query("SELECT user_id,share_cents FROM expense_participants WHERE expense_id=$1 AND NOT is_deleted ORDER BY user_id",[expense]);
    const others=parts.rows.map(p=>p.user_id).filter(uid=>uid!==user.id);
    if(!await activeMembers(client,id,[user.id,...others]))fail(409,"former_member");
    const pending=await client.query(`SELECT 1 FROM upi_claims WHERE room_id=$1 AND state='WAITING'
      AND ((payer=$2 AND recipient=ANY($3::uuid[])) OR (recipient=$2 AND payer=ANY($3::uuid[])))`,[id,user.id,others]);
    if(pending.rowCount)fail(409,"awaiting_confirmation");
    if((await client.query("SELECT 1 FROM recurring_expenses WHERE source_id=$1 AND active",[expense])).rowCount)
      fail(409,"stop_schedule");
    await client.query("UPDATE expenses SET is_deleted=$2,updated_at=$3,revision=revision+1 WHERE id=$1",[expense,remove,now]);
    const kind=remove?"removed":"restored";
    const previous={description:bill.description,amount:Number(bill.amount_cents),type:bill.split_type,
      shares:parts.rows.map(p=>({user_id:p.user_id,share_paise:Number(p.share_cents)}))};
    await client.query(`INSERT INTO expense_edits(expense_id,revision,editor,edited_at,previous,replacement)
      VALUES($1,$2,$3,$4,$5,$6)`,[expense,revision+1,user.id,now,previous,{...previous,action:kind}]);
    await recordRoomChange(client,id,expense,kind,others,kind+":"+expense+":"+(revision+1));
  });
  afterCommit();
  return {ok:true};
}));
export default router;
