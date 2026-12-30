import {Router} from "express";
import {query,withTransaction} from "../db.js";
import {publicKey, reminders, drain, sendTest} from "../delivery.js";

export async function cron(req,res,next) {
  if (!process.env.CRON_SECRET || req.get("authorization") !== "Bearer "+process.env.CRON_SECRET)
    return res.sendStatus(401);
  try {
    await reminders();
    if (publicKey()) await drain();
    res.sendStatus(204);
  } catch (err) { next(err); }
}

const router = Router();
function validEndpoint(value) {
  if (typeof value !== "string" || value.length>2048) return false;
  try {
    const url = new URL(value);
    return url.protocol==="https:" && !url.port && !url.username && !url.password &&
      /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|([a-z0-9-]+\.)*push\.apple\.com|([a-z0-9-]+\.)+notify\.windows\.com)$/.test(url.hostname);
  } catch { return false; }
}
router.post("/push/:action", async (req,res,next) => {
  try {
    const {action}=req.params;
    const {endpoint,keys}=req.body || {};
    const args = [req.sessionDigest,endpoint];
    if (action==="status") {
      const result=await query(`SELECT EXISTS(SELECT 1 FROM push_devices WHERE session_digest=$1 AND endpoint=$2) AS enabled,
        (SELECT json_build_object('muted',p.muted,'reminders',p.reminders,'zone',p.zone,
        'start',to_char(p.quiet_start,'HH24:MI'),'end',to_char(p.quiet_end,'HH24:MI'))
        FROM notification_settings p WHERE user_id=$3) AS preferences`,[...args,req.user.id]);
      return res.json({key:publicKey(),cron:!!process.env.CRON_SECRET,...result.rows[0]});
    }
    if (!validEndpoint(endpoint)) return res.sendStatus(400);
    if (action==="test") {
      if (!publicKey()) return res.sendStatus(503);
      const {rows}=await query(`UPDATE push_devices SET last_test=now()
        WHERE session_digest=$1 AND endpoint=$2 AND (last_test IS NULL OR last_test<now()-interval '60 seconds')
        RETURNING id,endpoint,keys`,args);
      if (!rows.length) return res.sendStatus(429);
      return res.sendStatus(await sendTest(rows[0]));
    }
    if (action==="disable") {
      await query("DELETE FROM push_devices WHERE session_digest=$1 AND endpoint=$2",args);
    } else if (action==="enable") {
      if (!publicKey()) return res.sendStatus(503);
      if (!/^B[\w-]{86}$/.test(keys?.p256dh) || !/^[\w-]{22}$/.test(keys?.auth)) return res.sendStatus(400);
      const bound=await withTransaction(async client=>{
        const data=JSON.stringify({auth:keys.auth,p256dh:keys.p256dh});
        // Discard the previous session's pending events before rebinding this browser.
        await client.query("DELETE FROM push_devices WHERE endpoint=$2 AND keys=$3 AND session_digest<>$1",[...args,data]);
        return client.query(`INSERT INTO push_devices(session_digest,endpoint,keys) VALUES ($1,$2,$3)
          ON CONFLICT(endpoint) DO UPDATE SET keys=$3 WHERE push_devices.keys=EXCLUDED.keys
          AND push_devices.session_digest=$1`,[...args,data]);
      });
      if (!bound.rowCount) return res.sendStatus(409);
    } else return res.sendStatus(404);
    res.sendStatus(204);
  } catch (err) { next(err); }
});
// The inbox is account-scoped. Membership is rechecked on every read.
router.get("/notifications", async (req,res,next)=>{
  try {
    const {rows}=await query(`
      SELECT n.id,n.kind,n.room_id AS room,n.entry_id AS entry,r.name AS ledger,
        n.created_at AS created,n.read_at IS NULL AS unread,
        c.state AS claim_state,
        CASE WHEN n.kind='joined' THEN u.name END AS member
      FROM notifications n
      JOIN rooms r ON r.id=n.room_id AND NOT r.is_deleted
      JOIN room_members m ON m.room_id=n.room_id AND m.user_id=n.user_id AND NOT m.is_deleted
      LEFT JOIN upi_claims c ON n.kind='claimed' AND c.id=n.entry_id AND c.room_id=n.room_id
      LEFT JOIN users u ON n.kind='joined' AND u.id=n.entry_id
      WHERE n.user_id=$1 AND n.created_at>now()-interval '30 days'
      ORDER BY n.created_at DESC,n.id LIMIT 100`,[req.user.id]);
    res.json(rows);
  } catch(err){next(err);}
});

const uuid = value=>typeof value==="string" && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
router.post("/notifications/read",async (req,res,next)=>{
  try {
    const ids=req.body?.ids;
    if(!Array.isArray(ids)||ids.length>100||!ids.every(uuid)) return res.sendStatus(422);
    await query("UPDATE notifications SET read_at=now() WHERE user_id=$1 AND id=ANY($2::uuid[]) AND read_at IS NULL",[req.user.id,ids]);
    res.sendStatus(204);
  } catch(err){next(err);}
});

router.put("/notifications/preferences",async (req,res,next)=>{
  try {
    const {muted,reminders,start,end,zone}=req.body||{};
    const time=t=>typeof t==="string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
    if (!Array.isArray(muted)||muted.length>500||!muted.every(uuid)||typeof reminders!=="boolean"||
        !(start===null && end===null || time(start)&&time(end)&&start!==end)||
        typeof zone!=="string"||zone.length>100) return res.sendStatus(422);
    const result=await query(`INSERT INTO notification_settings(user_id,muted,reminders,quiet_start,quiet_end,zone)
      SELECT $1,$2::uuid[],$3,$4,$5,$6
      WHERE EXISTS (SELECT 1 FROM pg_timezone_names WHERE name=$6)
        AND (SELECT count(*) FROM room_members WHERE user_id=$1 AND NOT is_deleted AND room_id=ANY($2::uuid[]))=cardinality($2::uuid[])
      ON CONFLICT(user_id) DO UPDATE SET muted=excluded.muted,reminders=excluded.reminders,
        quiet_start=excluded.quiet_start,quiet_end=excluded.quiet_end,zone=excluded.zone`,
      [req.user.id,muted,reminders,start,end,zone]);
    res.sendStatus(result.rowCount?204:422);
  } catch(err){next(err);}
});

export default router;
