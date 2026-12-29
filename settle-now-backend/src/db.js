import { rootCertificates } from "node:tls";
import supabaseRoot from "./supabase-ca.js";
import pg from "pg";

let pool;

// Supabase transaction pooling does not preserve session-level search paths.
export function usesPrivateSchema() {
    const url = process.env.DATABASE_URL;
    return process.env.DB_SCHEMA === "settle_now" ||
        Boolean(url && /\.supabase\.(com|co)$/.test(new URL(url).hostname));
}

export function connectionOptions(value) {
    const url = new URL(value);
    if (!/\.supabase\.(com|co)$/.test(url.hostname)) {
        if (process.env.VERCEL) throw new Error("Supabase host required");
        return { connectionString: value };
    }
    url.search = "";
    return { connectionString: url.href, ssl: { rejectUnauthorized: true,
        ...(process.env.SUPABASE_CA_PEM ? {ca: process.env.SUPABASE_CA_PEM.replaceAll("\\n","\n")} : {ca: [...rootCertificates, supabaseRoot]}) } };
}

export function getPool() {
    if (!pool) {
        pool = new pg.Pool({
            ...connectionOptions(process.env.DATABASE_URL),
            max: usesPrivateSchema() ? 2 : 10,
            connectionTimeoutMillis: 8000,
            idleTimeoutMillis: 30_000,
        });
        pool.on("error", (err) => {
            console.error("[pg] idle client error", err.code);
        });
    }
    return pool;
}

// Schema-qualified statements work through the transaction pooler in one round trip.
export function schemaName() {
    return usesPrivateSchema() ? "settle_now" : "public";
}

export async function query(text, params) {
    if (usesPrivateSchema()) return withTransaction(client => client.query(text, params));
    return getPool().query(text, params);
}

/**
 * Run `fn` inside a transaction; rolls back on throw.
 * Used so a rejected expense allocation writes NOTHING (acceptance #12).
 */
export async function withTransaction(fn) {
    const client = await getPool().connect();
    try {
        await client.query(usesPrivateSchema() ? "BEGIN; SET LOCAL search_path TO settle_now" : "BEGIN");
        const result = await fn(client);
        await client.query("COMMIT");
        return result;
    } catch (err) {
        try { await client.query("ROLLBACK"); } catch { /* already ended */ }
        throw err;
    } finally {
        client.release();
    }
}
