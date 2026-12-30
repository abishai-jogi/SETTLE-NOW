import {createHash} from "node:crypto";
import * as webpush from "web-push";
import {waitUntil} from "@vercel/functions";
import {query} from "./db.js";

// Called under the room lock. A committed key can never be reused for different data.
export async function replay(client, id, fields) {
  const hash = createHash("sha256").update(JSON.stringify(fields)).digest("hex");
  const saved = await client.query(
    "INSERT INTO ledger_requests VALUES ($1,$2) ON CONFLICT DO NOTHING", [id, hash]);
  if (saved.rowCount) return false;
  const prior = await client.query("SELECT fingerprint FROM ledger_requests WHERE id=$1", [id]);
  if (prior.rows[0]?.fingerprint !== hash) throw Object.assign(new Error(), {code:"duplicate"});
  return true;
}

export function publicKey() {
  const {VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT} = process.env;
  return VAPID_PRIVATE_KEY && VAPID_SUBJECT && VAPID_PUBLIC_KEY || null;
}

// Inbox entries are per member, independent of device permissions. Delivery
// preferences suppress the push only, so muted activity is still reviewable.
const fanOut = `
  INSERT INTO push_events(device,event_key,room_id,entry_id,kind)
  SELECT d.id,n.room_id||':'||n.event_key,n.room_id,n.entry_id,n.kind
  FROM added n
  JOIN login_sessions s ON s.user_id=n.user_id AND s.expires_at>now()
  JOIN push_devices d ON d.session_digest=s.digest
  LEFT JOIN notification_settings p ON p.user_id=n.user_id
  CROSS JOIN LATERAL (SELECT (now() AT TIME ZONE p.zone)::time AS local_time) t
  WHERE NOT COALESCE(n.room_id=ANY(p.muted),false)
    AND (n.kind<>'reminder' OR COALESCE(p.reminders,true))
    AND (p.quiet_start IS NULL OR CASE WHEN p.quiet_start<p.quiet_end
      THEN t.local_time<p.quiet_start OR t.local_time>=p.quiet_end
      ELSE t.local_time>=p.quiet_end AND t.local_time<p.quiet_start END)
  ON CONFLICT DO NOTHING`;

// Publish each committed ledger change, even when there are no push recipients.
// The room lock makes the timestamp strictly increasing across concurrent writers.
export async function recordRoomChange(client, room, entry, kind, recipients, eventKey=kind+":"+entry) {
  await client.query(`WITH changed AS (
    UPDATE rooms SET updated_at=greatest(updated_at+1,$6::bigint) WHERE id=$2
  ), added AS (
    INSERT INTO notifications(user_id,event_key,room_id,entry_id,kind)
    SELECT user_id,$1,$2,$3,$4 FROM room_members
    WHERE room_id=$2 AND user_id=ANY($5::uuid[]) AND NOT is_deleted
    ON CONFLICT DO NOTHING RETURNING *
  ) ${fanOut}`,[eventKey,room,entry,kind,recipients,Date.now()]);
}

// Only pairs with no activity for 24 hours qualify. One reminder per debtor and room per UTC day.
export async function reminders() {
  await query(`WITH movement AS (
    SELECT e.room_id,ep.user_id a,e.paid_by b,ep.share_cents delta,e.created_at stamp,e.id
    FROM expenses e JOIN expense_participants ep ON e.id=ep.expense_id
    WHERE NOT e.is_deleted AND NOT ep.is_deleted AND ep.user_id<>e.paid_by AND ep.share_cents>0
    UNION ALL
    SELECT room_id,from_user,to_user,-amount_cents,updated_at,id FROM settlements
    WHERE NOT is_deleted AND status IN ('COMPLETED','PENDING')
  ), due AS (
    SELECT room_id,a,b,sum(delta) amount,max(stamp) stamp,(array_agg(id ORDER BY stamp DESC,id))[1] entry
    FROM (SELECT * FROM movement UNION ALL SELECT room_id,b,a,-delta,stamp,id FROM movement) m
    GROUP BY room_id,a,b HAVING sum(delta)>0 AND max(stamp)<extract(epoch FROM now()-interval '24 hours')*1000
  ), added AS (
    INSERT INTO notifications(user_id,event_key,room_id,entry_id,kind)
    SELECT DISTINCT ON (x.a,x.room_id) x.a,'daily:'||(now() AT TIME ZONE 'UTC')::date,
      x.room_id,x.entry,'reminder' FROM due x
    JOIN rooms r ON r.id=x.room_id AND NOT r.is_deleted
    JOIN room_members m ON m.room_id=x.room_id AND m.user_id=x.a AND NOT m.is_deleted
    WHERE NOT EXISTS (SELECT 1 FROM upi_claims c WHERE c.room_id=x.room_id AND c.payer=x.a AND c.recipient=x.b AND c.state='WAITING')
    ORDER BY x.a,x.room_id,x.amount DESC,x.b
    ON CONFLICT DO NOTHING RETURNING *
  ) ${fanOut}`);
  await query("DELETE FROM notifications WHERE created_at<now()-interval '30 days'");
  await query("DELETE FROM push_events WHERE created_at<now()-interval '8 days'");
}

export async function sendTest(device,send=webpush.sendNotification.bind(webpush)) {
  try {
    await send({endpoint:device.endpoint,keys:device.keys},JSON.stringify({kind:"test"}),{
      TTL:60,timeout:6000,vapidDetails:{subject:process.env.VAPID_SUBJECT,
        publicKey:publicKey(),privateKey:process.env.VAPID_PRIVATE_KEY}
    });
    return 202; // Accepted by the provider. Only the user can verify display.
  } catch(error) {
    if ([404,410].includes(error.statusCode)) {
      await query("DELETE FROM push_devices WHERE id=$1",[device.id]);
      return 410;
    }
    return 502;
  }
}

// Claim before sending. An ambiguous provider timeout must never generate a second send.
export async function drain(send = webpush.sendNotification.bind(webpush)) {
  const {rows} = await query(`WITH picked AS (
    SELECT e.device,e.event_key,d.endpoint,d.keys FROM push_events e
    JOIN push_devices d ON d.id=e.device JOIN login_sessions s ON s.digest=d.session_digest
    JOIN rooms r ON r.id=e.room_id AND NOT r.is_deleted
    JOIN room_members m ON m.room_id=e.room_id AND m.user_id=s.user_id AND NOT m.is_deleted
    WHERE e.claimed_at IS NULL AND s.expires_at>now() AND e.created_at>now()-interval '1 day'
    ORDER BY e.created_at LIMIT 50 FOR UPDATE OF e SKIP LOCKED
  ) UPDATE push_events e SET claimed_at=now() FROM picked p
    WHERE e.device=p.device AND e.event_key=p.event_key
    RETURNING e.*,p.endpoint,p.keys`);
  await Promise.all(rows.map(async row => {
    const {endpoint,keys,kind,room_id:room,entry_id:entry,event_key:tag} = row;
    try {
      await send({endpoint,keys},JSON.stringify({kind,room,entry,tag}),{
        TTL:3600, timeout:6000, vapidDetails:{subject:process.env.VAPID_SUBJECT,
          publicKey:publicKey(),privateKey:process.env.VAPID_PRIVATE_KEY}
      });
    } catch (error) {
      if ([404,410].includes(error.statusCode)) await query("DELETE FROM push_devices WHERE id=$1",[row.device]);
      else console.warn("[push] delivery unconfirmed");
    }
  }));
}
export function afterCommit() {
  if (publicKey()) waitUntil(drain().catch(() => console.warn("[push] queue unavailable")));
}
