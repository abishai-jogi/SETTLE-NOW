import push, {cron} from "./routes/push.js";
import express from "express";
import { query } from "./db.js";

const app = express();
app.use(express.json({ limit: "2mb" }));

app.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (_req.method === "OPTIONS") return res.sendStatus(204);
    next();
});

app.get(["/health", "/api/health"], async (_req, res) => {
    try {
        await query("SELECT 1 FROM login_sessions,ledger_requests,push_devices,push_events,upi_claims,upi_profiles,notifications,notification_settings LIMIT 0");
        res.json({ ok: true, service: "settle-now", time_ms: Date.now() });
    } catch {
        res.status(503).json({ ok: false, service: "settle-now" });
    }
});

app.get("/api/reminders",cron);
app.use("/api", (await import("./routes/accounts.js")).default);
app.use("/api",push);
app.use("/api", (await import("./routes/upi.js")).default);
app.use("/api", (await import("./routes/rooms.js")).default);

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
    if (err.status === 400 || err.status === 413) return res.status(err.status).json({error:"invalid_body"});
    console.error("[http]", err.code);
    res.status(500).json({ error: "internal" });
});

export default app;
