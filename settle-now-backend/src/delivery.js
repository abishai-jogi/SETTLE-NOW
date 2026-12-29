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

export async function enqueue(client, room, entry, kind, recipients) {
  await client.query(`INSERT INTO push_events(device,event_key,room_id,entry_id,kind)
    SELECT d.id,$1,$2,$3,$4 FROM push_devices d
    JOIN login_sessions s ON s.digest=d.session_digest
    WHERE s.user_id=ANY($5::uuid[]) AND s.expires_at>now()
    ON CONFLICT DO NOTHING`,[kind+":"+entry,room,entry,kind,recipients]);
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
  )
  INSERT INTO push_events(device,event_key,room_id,entry_id,kind)
  SELECT DISTINCT ON (d.id,x.room_id) d.id,'daily:'||x.room_id||':'||(now() AT TIME ZONE 'UTC')::date,
    x.room_id,x.entry,'reminder' FROM due x
  JOIN rooms r ON r.id=x.room_id AND NOT r.is_deleted
  JOIN login_sessions s ON x.a=s.user_id AND s.expires_at>now()
  JOIN push_devices d ON d.session_digest=s.digest
  WHERE NOT EXISTS (SELECT 1 FROM upi_claims c WHERE c.room_id=x.room_id AND c.payer=x.a AND c.recipient=x.b AND c.state='WAITING')
  ORDER BY d.id,x.room_id,x.amount DESC,x.b
  ON CONFLICT DO NOTHING`);
  await query("DELETE FROM push_events WHERE created_at<now()-interval '8 days'");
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
