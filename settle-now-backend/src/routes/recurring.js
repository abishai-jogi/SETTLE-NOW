import { Router } from "express";
import { randomUUID } from "node:crypto";
import { activeMembers } from "./roomSettings.js";
import { withTransaction } from "../db.js";

const router = Router();
const uuid = value => typeof value === "string" && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const today = "(now() AT TIME ZONE 'Asia/Kolkata')::date";
const month = "date_trunc('month'," + today + ")::date";
// No backlog. A missed review rolls forward, retaining the original day.
const effective = "greatest(next_month," + month + ")";
const due = `least(${effective} + (day_of_month - 1), (${effective} + interval '1 month')::date - 1)`;
const conflict = () => { throw Object.assign(new Error(), {code:"schedule_changed"}); };

export async function schedules(run, room, user) {
  const result = await run(`
    SELECT schedule_id AS id, source_id AS source, day_of_month AS day,
           to_char(${due},'YYYY-MM-DD') AS date, ${due} <= ${today} AS ready
    FROM recurring_expenses s JOIN expenses e ON e.id=s.source_id
    WHERE e.room_id=$1 AND e.paid_by=$2 AND NOT e.is_deleted AND active
    ORDER BY ${due}, source_id`, [room,user]);
  return result.rows;
}

// Called under the same room lock and transaction as the new expense.
// A stale review on another device cannot consume the following month.
export async function advance(client, room, user, occurrence, stop=false) {
  if (!uuid(occurrence?.id) || typeof occurrence.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(occurrence.date)) conflict();
  const result = await client.query(`
    UPDATE recurring_expenses s SET active=NOT $5::boolean,
      next_month=CASE WHEN $5 THEN next_month ELSE (${month} + interval '1 month')::date END
    FROM expenses e
    WHERE s.source_id=e.id AND e.room_id=$1 AND e.paid_by=$2 AND NOT e.is_deleted
      AND active AND schedule_id=$3 AND to_char(${due},'YYYY-MM-DD')=$4
      AND ($5 OR ${due} <= ${today})`,[room,user,occurrence.id,occurrence.date,stop]);
  if (!result.rowCount) conflict();
}

router.post("/rooms/:id/recurring", async ({params:{id},user,body},res,next) => {
  const {action,source,day} = body || {};
  if (!["start","skip","stop"].includes(action) ||
      (action==="start" && (!uuid(source) || !Number.isInteger(day) || day<1 || day>31))) {
    return res.status(422).json({error:"invalid_schedule"});
  }
  try {
    await withTransaction(async client => {
      const locked = await client.query(`SELECT r.id FROM rooms r JOIN room_members m ON m.room_id=r.id
        WHERE r.id=$1 AND m.user_id=$2 AND NOT r.is_deleted AND NOT m.is_deleted FOR UPDATE OF r`,[id,user.id]);
        if (!locked.rowCount || !await activeMembers(client,id,[user.id])) conflict();
      if (action==="start") {
        const result = await client.query(`
          INSERT INTO recurring_expenses(source_id,schedule_id,day_of_month,next_month)
          SELECT id,$4,$5,greatest(${month}, (date_trunc('month',to_timestamp(created_at/1000.0)
              AT TIME ZONE 'Asia/Kolkata') + interval '1 month')::date)
          FROM expenses WHERE room_id=$1 AND paid_by=$2 AND id=$3 AND NOT is_deleted
          AND NOT EXISTS (SELECT 1 FROM expense_participants ep JOIN room_members m ON m.room_id=$1 AND m.user_id=ep.user_id
            WHERE ep.expense_id=$3 AND NOT ep.is_deleted AND m.is_deleted)
          ON CONFLICT (source_id) DO UPDATE SET active=true, schedule_id=excluded.schedule_id,
            day_of_month=excluded.day_of_month, next_month=greatest(recurring_expenses.next_month,excluded.next_month)
          WHERE NOT recurring_expenses.active`,[id,user.id,source,randomUUID(),day]);
        if (!result.rowCount) conflict();
      } else {
        await advance(client,id,user.id,body,action==="stop");
      }
      await client.query("UPDATE rooms SET updated_at=greatest(updated_at+1,$2::bigint) WHERE id=$1",[id,Date.now()]);
    });
    res.json({ok:true});
  } catch(error) {
    if (error.code==="schedule_changed") return res.status(409).json({error:error.code});
    next(error);
  }
});
export default router;
