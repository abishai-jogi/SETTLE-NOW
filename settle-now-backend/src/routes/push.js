import {Router} from "express";
import {query,withTransaction} from "../db.js";
import {publicKey, reminders, drain} from "../delivery.js";

export async function cron(req,res,next) {
  if (!process.env.CRON_SECRET || req.get("authorization") !== "Bearer "+process.env.CRON_SECRET)
    return res.sendStatus(401);
  if (!publicKey()) return res.sendStatus(503);
  try {
    await reminders();
    await drain();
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
      const result=await query("SELECT 1 FROM push_devices WHERE session_digest=$1 AND endpoint=$2",args);
      return res.json({key:publicKey(),enabled:!!result.rowCount});
    }
    if (!validEndpoint(endpoint)) return res.sendStatus(400);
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
export default router;
