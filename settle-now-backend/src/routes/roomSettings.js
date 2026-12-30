import { withTransaction } from "../db.js";
import { outstandingPaise } from "../lib/outstanding.js";

export async function activeMembers(client,room,ids) {
  const unique=[...new Set(ids)];
  const result=await client.query("SELECT user_id FROM room_members WHERE room_id=$1 AND user_id=ANY($2::uuid[]) AND NOT is_deleted",[room,unique]);
  return result.rowCount===unique.length;
}

function reject(status,reason) {
  throw Object.assign(new Error(reason),{status,reason});
}

export function roomSettings(newCode) {
  return async ({params:{id},user,body},res,next)=>{
    const {action,name,member,successor}=body||{};
    try {
      const result=await withTransaction(async client=>{
        const {rows:[room]}=await client.query("SELECT created_by,invite_code FROM rooms WHERE id=$1 AND NOT is_deleted FOR UPDATE",[id]);
        if(!room)reject(404,"room_not_found");
        const {rows}=await client.query("SELECT user_id FROM room_members WHERE room_id=$1 AND NOT is_deleted",[id]);
        const members=rows.map(m=>m.user_id);
        if(!members.includes(user.id))reject(403,"membership_required");
        const owner=room.created_by===user.id;
        if(!owner && action!=="leave")reject(403,"owner_only");
        let creator=room.created_by,code=room.invite_code;
        if(action==="rename") {
          if(typeof name!=="string" || !name.trim() || name.length>100)reject(422,"invalid_name");
        } else if(action==="leave" || action==="remove") {
          const target=action==="leave"?user.id:member;
          if(!members.includes(target) || (action==="remove" && target===creator))reject(422,"invalid_member");
          if(target===creator) {
            if(!members.includes(successor) || successor===creator)reject(422,"choose_owner");
            creator=successor;
          }
          // A zero net can hide opposing debts to two different people.
          const pending=await client.query(`SELECT 1 FROM upi_claims WHERE room_id=$1 AND state='WAITING' AND $2 IN (payer,recipient)
            UNION ALL SELECT 1 FROM settlements WHERE room_id=$1 AND NOT is_deleted AND status='PENDING' AND $2 IN (from_user,to_user)`,[id,target]);
          if(pending.rowCount)reject(409,"unsettled");
          for(const other of members) {
            if(other!==target && await outstandingPaise(client,id,target,other)!==0)reject(409,"unsettled");
          }
          await client.query("UPDATE room_members SET is_deleted=true WHERE room_id=$1 AND user_id=$2",[id,target]);
          await client.query(`UPDATE recurring_expenses s SET active=false FROM expenses e
            WHERE s.source_id=e.id AND e.room_id=$1 AND s.active AND (e.paid_by=$2 OR EXISTS
            (SELECT 1 FROM expense_participants ep WHERE ep.expense_id=e.id AND ep.user_id=$2 AND NOT ep.is_deleted))`,[id,target]);
        } else if(action!=="rotate")reject(422,"invalid_action");
        if(action!=="rename") {
          do {code=newCode();} while(code===room.invite_code);
        }
        await client.query(`UPDATE rooms SET name=coalesce($2,name),invite_code=$3,created_by=$4,
          updated_at=greatest(updated_at+1,$5::bigint) WHERE id=$1`,
          [id,action==="rename"?name.trim():null,code,creator,Date.now()]);
        return {ok:true};
      });
      res.json(result);
    }catch(err){
      if(err.reason)return res.status(err.status).json({error:err.reason});
      if(err.code==="23505")return res.status(409).json({error:"code_busy"});
      next(err);
    }
  };
}
