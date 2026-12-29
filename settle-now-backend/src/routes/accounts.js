import { Router } from "express";
import { randomBytes, randomUUID, createHash, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { getPool, schemaName } from "../db.js";

const router = Router();
const schema = schemaName();
const derive = promisify(scrypt);
const digest = value => createHash("sha256").update(value).digest("hex");
const route = fn => (req, res, next) => fn(req, res, next).catch(next);
// Browser sessions use a host-only cookie. Existing bearer clients keep their original contract.
const cookieName = "__Host-settle";
const sessionOptions = { httpOnly:true, secure:true, sameSite:"lax", path:"/" };
const browser = req => req.get("X-Settle-Client")==="pwa";
const attempts = new Map();
const windowMs = 60000;

function throttle(req, res, next) {
  const now = Date.now();
  for (const [key, value] of attempts) if (value.until <= now) attempts.delete(key);
  const record = attempts.get(req.ip) || { count: 0, until: now + windowMs };
  attempts.set(req.ip, record);
  if (++record.count > 40) return res.status(429).json({ error: "slow_down" });
  next();
}

router.post(["/auth/signup", "/auth/login"], throttle, route(async (req, res) => {
  const { name, password } = req.body ?? {};
  if (typeof name !== "string" || !name.trim() || name.length > 60 ||
      typeof password !== "string" || password.length < 8 || password.length > 256) {
    return res.status(400).json({ error: "invalid_credentials" });
  }
  const login = name.trim().normalize("NFKC").toLowerCase();
  const signup = req.path.toLowerCase().replace(/\/$/, "") === "/auth/signup";
  const existing = signup ? null : (await getPool().query(
    `SELECT id, name, color, salt, password_hash FROM ${schema}.users WHERE login_name=$1 AND NOT is_deleted`, [login]
  )).rows[0];
  const salt = existing?.salt || randomBytes(16).toString("hex");
  const key = await derive(password, salt, 64, { N: 131072, r: 8, p: 1, maxmem: 192 * 1024 ** 2 });
  const token = randomBytes(32).toString("hex");
  const days = browser(req) ? 30 : 7;
  let user;
  if (signup) {
    const palette = ["#38699f", "#7b4b94", "#4a8c52", "#b0413e", "#7a5230"];
    const color = palette[randomBytes(1)[0] % palette.length];
    // The account and first session either both commit or neither does.
    const created = await getPool().query(
      `WITH account AS (
         INSERT INTO ${schema}.users(id,login_name,name,color,salt,password_hash,created_at,updated_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$7) ON CONFLICT(login_name) DO NOTHING RETURNING id,name,color
       ), session AS (
         INSERT INTO ${schema}.login_sessions SELECT $8,id,now()+$9::int*interval '1 day' FROM account
       )
       SELECT * FROM account`,
      [randomUUID(), login, name.trim(), color, salt, key.toString("hex"), Date.now(), digest(token), days]
    );
    user = created.rows[0];
    if (!user) return res.status(409).json({ error: "name_taken" });
  } else {
    if (!existing || !timingSafeEqual(Buffer.from(existing.password_hash, "hex"), key)) {
      return res.status(401).json({ error: "incorrect" });
    }
    user = { id: existing.id, name: existing.name, color: existing.color };
    await getPool().query(
      `WITH expired AS (DELETE FROM ${schema}.login_sessions WHERE expires_at <= now())
       INSERT INTO ${schema}.login_sessions VALUES ($1,$2,now()+$3::int*interval '1 day')`,
      [digest(token), user.id, days]
    );
  }
  if (browser(req)) {
    const maxAge = days * 86400000;
    res.cookie(cookieName, token, {...sessionOptions,maxAge});
    return res.json({user,expiresAt:Date.now()+maxAge});
  }
  res.json({ user, token });
}));

router.use(route(async (req, res, next) => {
  // A custom header is required for every cookie request, including mutations.
  const token = browser(req)
    ? req.get("Cookie")?.match(/(?:^|;\s*)__Host-settle=([a-f0-9]{64})(?:;|$)/)?.[1]
    : req.get("Authorization")?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  if (token) {
    req.sessionDigest = digest(token);
    req.user = (await getPool().query(
      `SELECT u.id, u.name, u.color FROM ${schema}.users u JOIN ${schema}.login_sessions s ON s.user_id=u.id WHERE digest=$1 AND expires_at>now() AND NOT u.is_deleted`,
      [req.sessionDigest]
    )).rows[0];
  }
  if (!req.user || (browser(req) && req.get("X-Settle-User") !== req.user.id)) return res.status(401).json({ error: "sign_in_required" });
  next();
}));

router.get("/auth/session", (req,res) => res.json({user:req.user}));

router.post("/auth/logout", route(async (req, res) => {
  await getPool().query(`DELETE FROM ${schema}.login_sessions WHERE digest=$1`, [req.sessionDigest]);
  if (browser(req)) res.clearCookie(cookieName, sessionOptions);
  res.sendStatus(204);
}));

router.get("/me/rooms", route(async (req, res) => {
  const rooms = await getPool().query(
    `SELECT r.id,r.name,r.invite_code AS "inviteCode",r.created_by AS "createdBy",
            r.created_at AS "createdAt",r.is_deleted AS deleted,
            ARRAY(SELECT user_id FROM ${schema}.room_members WHERE room_id=r.id AND NOT is_deleted ORDER BY joined_at) AS "memberIds"
     FROM ${schema}.rooms r JOIN ${schema}.room_members m ON m.room_id=r.id
     WHERE m.user_id=$1 AND (NOT m.is_deleted OR r.is_deleted) ORDER BY r.created_at DESC`,
    [req.user.id]
  );
  res.json({ rooms: rooms.rows });
}));

router.post("/rooms/join", throttle);
router.use("/rooms/:id", route(async (req, res, next) => {
  const { id } = req.params;
  if (["create","join"].includes(id)) return next();
  if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))
    return res.status(404).json({ error: "invalid_room" });
  const members = (await getPool().query(`SELECT user_id FROM ${schema}.room_members WHERE room_id=$1 AND NOT is_deleted`, [id])).rows.map(m => m.user_id);
  const denied = () => res.status(403).json({ error: "membership_required" });
  if (!members.includes(req.user.id)) return denied();
  const data = req.body ?? {};
  if (req.method === "POST" && req.path.toLowerCase().startsWith("/expenses")) {
    const ids = data.participant_ids ?? data.split_among;
    if (data.paid_by !== req.user.id || !Array.isArray(ids) || ids.some(uid => !members.includes(uid))) return denied();
  }
  if (req.method === "POST" && req.path.toLowerCase().startsWith("/settlements")) {
    if (data.from_user !== req.user.id || !members.includes(data.to_user) || data.to_user === req.user.id) return denied();
    data.created_by = req.user.id;
  }
  next();
}));
export default router;
