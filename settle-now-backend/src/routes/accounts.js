import { Router } from "express";
import { randomBytes, randomUUID, createHash, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { getPool, schemaName, withTransaction } from "../db.js";

const router = Router();
const schema = schemaName();
const deriveKey = promisify(scrypt);
const derive = (password,salt) => deriveKey(password,salt,64,{N:131072,r:8,p:1,maxmem:192*1024**2});
const loginName = name => name.trim().normalize("NFKC").toLowerCase();
const validPassword = password => typeof password==="string" && password.length>=8 && password.length<=256;
const newCode = () => randomBytes(16).toString("hex").toUpperCase().match(/.{4}/g).join("-");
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
      !validPassword(password)) {
    return res.status(400).json({ error: "invalid_credentials" });
  }
  const login = loginName(name);
  const signup = req.path.toLowerCase().replace(/\/$/, "") === "/auth/signup";
  const existing = signup ? null : (await getPool().query(
    `SELECT id, name, color, salt, password_hash FROM ${schema}.users WHERE login_name=$1 AND NOT is_deleted`, [login]
  )).rows[0];
  const salt = existing?.salt || randomBytes(16).toString("hex");
  const key = await derive(password, salt);
  const recoveryCode = signup && browser(req) ? newCode() : undefined;
  const token = randomBytes(32).toString("hex");
  const days = browser(req) ? 30 : 7;
  let user;
  if (signup) {
    const palette = ["#38699f", "#7b4b94", "#4a8c52", "#b0413e", "#7a5230"];
    const color = palette[randomBytes(1)[0] % palette.length];
    // The account and first session either both commit or neither does.
    const created = await getPool().query(
      `WITH account AS (
         INSERT INTO ${schema}.users(id,login_name,name,color,salt,password_hash,created_at,updated_at,recovery_digest)
         VALUES($1,$2,$3,$4,$5,$6,$7,$7,$10) ON CONFLICT(login_name) DO NOTHING RETURNING id,name,color
       ), session AS (
         INSERT INTO ${schema}.login_sessions SELECT $8,id,now()+$9::int*interval '1 day' FROM account
       )
       SELECT * FROM account`,
      [randomUUID(), login, name.trim(), color, salt, key.toString("hex"), Date.now(), digest(token), days, recoveryCode ? digest(recoveryCode) : null]
    );
    user = created.rows[0];
    if (!user) return res.status(409).json({ error: "name_taken" });
  } else {
    if (!existing || !timingSafeEqual(Buffer.from(existing.password_hash, "hex"), key)) {
      return res.status(401).json({ error: "incorrect" });
    }
    user = { id: existing.id, name: existing.name, color: existing.color };
    // Serialize session creation with password resets, including in-flight logins.
    const session = await getPool().query(
      `WITH expired AS (DELETE FROM ${schema}.login_sessions WHERE expires_at <= now()),
       current_account AS (
         SELECT id FROM ${schema}.users WHERE id=$2 AND password_hash=$4 AND NOT is_deleted FOR UPDATE
       )
       INSERT INTO ${schema}.login_sessions
       SELECT $1,id,now()+$3::int*interval '1 day' FROM current_account`,
      [digest(token), user.id, days, existing.password_hash]
    );
    if (!session.rowCount) return res.status(401).json({error:"incorrect"});
  }
  if (browser(req)) {
    const maxAge = days * 86400000;
    res.cookie(cookieName, token, {...sessionOptions,maxAge});
    return res.json({user,expiresAt:Date.now()+maxAge,recoveryCode});
  }
  res.json({ user, token });
}));

router.post("/auth/reset", throttle, route(async (req,res)=>{
  const {name,code,password}=req.body??{};
  const invalid=()=>res.status(400).json({error:"invalid_recovery"});
  if(typeof name!=="string" || !name.trim() || name.length>60 ||
     typeof code!=="string" || code.length>80 || !validPassword(password)) return invalid();
  const compact=code.replace(/[\s-]/g,"").toUpperCase();
  if(!/^[A-F0-9]{32}$/.test(compact)) return invalid();
  const proof=digest(compact.match(/.{4}/g).join("-"));
  const login=loginName(name);
  // Reject unknown name/code pairs together before spending resources on scrypt.
  const account=await getPool().query(
    `SELECT id FROM ${schema}.users WHERE login_name=$1 AND recovery_digest=$2 AND NOT is_deleted`,
    [login,proof]);
  if(!account.rowCount) return invalid();
  const id=account.rows[0].id;
  const salt=randomBytes(16).toString("hex");
  const key=await derive(password,salt);
  const recoveryCode=newCode();
  const changed=await withTransaction(async client=>{
    // Recheck under the update lock. Only one concurrent redemption can win.
    const updated=await client.query(
      `UPDATE users SET salt=$3,password_hash=$4,recovery_digest=$5,updated_at=$6
       WHERE id=$1 AND recovery_digest=$2 AND NOT is_deleted`,
      [id,proof,salt,key.toString("hex"),digest(recoveryCode),Date.now()]);
    if(!updated.rowCount) return false;
    await client.query("DELETE FROM login_sessions WHERE user_id=$1",[id]);
    return true;
  });
  if(!changed) return invalid();
  res.json({recoveryCode});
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

router.post("/me/recovery-code",throttle,route(async (req,res)=>{
  const {password}=req.body??{};
  const invalid=()=>res.status(400).json({error:"incorrect_password"});
  if(!validPassword(password)) return invalid();
  const {rows:[account]}=await getPool().query(
    `SELECT salt,password_hash FROM ${schema}.users WHERE id=$1 AND NOT is_deleted`,[req.user.id]);
  if(!account || !timingSafeEqual(Buffer.from(account.password_hash,"hex"),await derive(password,account.salt))) return invalid();
  const recoveryCode=newCode();
  const result=await getPool().query(
    `UPDATE ${schema}.users SET recovery_digest=$1 WHERE id=$2 AND password_hash=$3 AND NOT is_deleted
     AND EXISTS (SELECT 1 FROM ${schema}.login_sessions WHERE digest=$4 AND user_id=$2 AND expires_at>now())`,
    [digest(recoveryCode),req.user.id,account.password_hash,req.sessionDigest]);
  if(!result.rowCount) return invalid();
  res.json({recoveryCode});
}));

router.post("/auth/logout", route(async (req, res) => {
  await getPool().query(`DELETE FROM ${schema}.login_sessions WHERE digest=$1`, [req.sessionDigest]);
  if (browser(req)) res.clearCookie(cookieName, sessionOptions);
  res.sendStatus(204);
}));

router.get("/me/rooms", route(async (req, res) => {
  const rooms = await getPool().query(
    `SELECT r.id,CASE WHEN NOT m.is_deleted THEN r.name END AS name,
            CASE WHEN NOT m.is_deleted THEN r.invite_code END AS "inviteCode",
            CASE WHEN NOT m.is_deleted THEN r.created_by END AS "createdBy",
            r.created_at AS "createdAt",(r.is_deleted OR m.is_deleted) AS deleted,
            ARRAY(SELECT user_id FROM ${schema}.room_members WHERE room_id=r.id AND NOT is_deleted AND NOT m.is_deleted ORDER BY joined_at) AS "memberIds"
     FROM ${schema}.rooms r JOIN ${schema}.room_members m ON m.room_id=r.id
     WHERE m.user_id=$1 ORDER BY r.created_at DESC`,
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
  const denied = () => res.status(403).json({ error: "membership_required" });
  if (req.method === "GET" && req.path === "/snapshot") {
    // Never answer a conditional request before checking current membership.
    const {rows:[room]}=await getPool().query(
      `SELECT r.updated_at, (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS today
       FROM ${schema}.rooms r JOIN ${schema}.room_members m ON m.room_id=r.id
       WHERE r.id=$1 AND m.user_id=$2 AND NOT m.is_deleted AND NOT r.is_deleted`,[id,req.user.id]);
    if (!room) return denied();
    const version=`2:${id}:${req.user.id}:${room.updated_at}:${room.today}`;
    res.set("X-Ledger-Version",version);
    if (req.get("X-Ledger-Version")===version) return res.status(204).end();
    return next();
  }
  const members = (await getPool().query(`SELECT user_id FROM ${schema}.room_members WHERE room_id=$1 AND NOT is_deleted`, [id])).rows.map(m => m.user_id);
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
