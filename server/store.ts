import * as fs from "fs";
import * as path from "path";
import type { ChatMessage, CustomerTx, Job, Payment, PlatformTx, User, Worker, WalletTx } from "../shared/types";

export interface DB {
  users: Record<string, User>;
  workers: Record<string, Worker>;
  jobs: Record<string, Job>;
  payments: Record<string, Payment>;
  walletTx: WalletTx[];
  customerTx: CustomerTx[];
  /** QuickFix's own money: how much commission admins have withdrawn so far, and the (newest first) withdrawal log. */
  platform: { withdrawn: number; tx: PlatformTx[] };
  messages: Record<string, ChatMessage[]>;
  settings: { commission_rate: number };
  /** Data-model version, see server/seed.ts. */
  version: number;
}

export const emptyDB = (): DB => ({
  users: {},
  workers: {},
  jobs: {},
  payments: {},
  walletTx: [],
  customerTx: [],
  platform: { withdrawn: 0, tx: [] },
  messages: {},
  settings: { commission_rate: Number(process.env.COMMISSION_RATE ?? 0.15) },
  version: 0,
});

/**
 * Storage backends, chosen from environment variables:
 *  - supabase: SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (free Postgres, recommended on Vercel)
 *  - upstash:  KV_REST_API_URL/TOKEN or UPSTASH_REDIS_REST_URL/TOKEN
 *  - file:     local development (.data/db.json)
 *  - memory:   tests, or Vercel with nothing configured (state is lost on cold starts)
 */
type Mode = "supabase" | "upstash" | "file" | "memory";

const supabaseUrl = () => (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const supabaseKey = () => process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || "";
const upstashUrl = () => process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const upstashToken = () => process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

export function storeMode(): Mode {
  if (process.env.QF_STORE === "memory") return "memory";
  if (supabaseUrl() && supabaseKey()) return "supabase";
  if (upstashUrl() && upstashToken()) return "upstash";
  if (process.env.VERCEL) return "memory";
  return "file";
}

const g = globalThis as unknown as { __qf_db?: DB; __qf_ver?: number; __qf_docs?: Record<string, string> };
const DB_KEY = "qf:db";
const VER_KEY = "qf:ver";
const FILE = path.join(process.cwd(), ".data", "db.json");

/** Version each loaded snapshot was read at, for optimistic concurrency on save. */
const versions = new WeakMap<DB, number>();

/* --------------------------------------------------------------- supabase */

interface SbResult {
  status: number;
  json: any;
}

/** Minimal PostgREST client for the single `qf_kv` table (see supabase/schema.sql). */
async function sb(method: string, query: string, body?: unknown, prefer?: string): Promise<SbResult> {
  const key = supabaseKey();
  const headers: Record<string, string> = { apikey: key, "Content-Type": "application/json" };
  // Legacy service_role keys are JWTs and go in Authorization too; new sb_secret_ keys are apikey-only.
  if (key.startsWith("eyJ")) headers.Authorization = `Bearer ${key}`;
  if (prefer) headers.Prefer = prefer;
  const res = await fetch(`${supabaseUrl()}/rest/v1/qf_kv${query}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON error page */
  }
  return { status: res.status, json };
}

function sbError(r: SbResult): Error {
  const detail = r.json?.message || r.json?.hint || r.json?.error || "";
  return new Error(`Supabase ${r.status}${detail ? `: ${detail}` : ""}`);
}

const eq = (v: string) => `eq.${encodeURIComponent(v)}`;

/* ---------------------------------------------------------------- upstash */

async function cmd(args: (string | number)[]): Promise<any> {
  const res = await fetch(upstashUrl() as string, {
    method: "POST",
    headers: { Authorization: `Bearer ${upstashToken()}`, "Content-Type": "application/json" },
    body: JSON.stringify(args),
  });
  if (!res.ok) throw new Error(`Store error ${res.status}`);
  const json = (await res.json()) as { result: unknown; error?: string };
  if (json.error) throw new Error(json.error);
  return json.result;
}

const CAS = `if (redis.call('GET', KEYS[2]) or '0') == ARGV[1] then
  redis.call('SET', KEYS[1], ARGV[2]); redis.call('SET', KEYS[2], ARGV[3]); return 1
else return 0 end`;

/* ------------------------------------------------------------- public API */

export async function loadDB(): Promise<DB> {
  const mode = storeMode();
  let db: DB;
  let ver = 0;
  if (mode === "supabase") {
    const r = await sb("GET", `?key=${eq("db")}&select=value,ver`);
    if (r.status !== 200) throw sbError(r);
    const row = r.json?.[0];
    db = row ? (JSON.parse(row.value) as DB) : emptyDB();
    ver = row ? Number(row.ver) : 0;
  } else if (mode === "upstash") {
    const [raw, v] = (await cmd(["MGET", DB_KEY, VER_KEY])) as [string | null, string | null];
    db = raw ? (JSON.parse(raw) as DB) : emptyDB();
    ver = Number(v || 0);
  } else if (mode === "file") {
    try {
      db = JSON.parse(fs.readFileSync(FILE, "utf8")) as DB;
    } catch {
      db = emptyDB();
    }
  } else {
    db = g.__qf_db ? (JSON.parse(JSON.stringify(g.__qf_db)) as DB) : emptyDB();
    ver = g.__qf_ver ?? 0;
  }
  db.messages ??= {};
  db.customerTx ??= [];
  db.platform ??= { withdrawn: 0, tx: [] };
  versions.set(db, ver);
  return db;
}

/** Returns false when another request saved first; the caller should reload and retry. */
export async function saveDB(db: DB): Promise<boolean> {
  const mode = storeMode();
  const ver = versions.get(db) ?? 0;
  if (mode === "supabase") {
    const value = JSON.stringify(db);
    if (ver === 0) {
      // First ever write: the insert fails with a unique violation if someone else got there first.
      const r = await sb("POST", "", { key: "db", value, ver: 1 }, "return=minimal");
      if (r.status === 409 || r.json?.code === "23505") return false;
      if (r.status >= 300) throw sbError(r);
      return true;
    }
    // Atomic compare-and-set: the row only updates if its version is still the one we read.
    const r = await sb("PATCH", `?key=${eq("db")}&ver=eq.${ver}`, { value, ver: ver + 1, updated_at: new Date().toISOString() }, "return=representation");
    if (r.status >= 300) throw sbError(r);
    return Array.isArray(r.json) && r.json.length === 1;
  }
  if (mode === "upstash") {
    const ok = await cmd(["EVAL", CAS, 2, DB_KEY, VER_KEY, String(ver), JSON.stringify(db), String(ver + 1)]);
    return ok === 1;
  }
  if (mode === "file") {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(db));
    return true;
  }
  if ((g.__qf_ver ?? 0) !== ver) return false;
  g.__qf_db = db;
  g.__qf_ver = ver + 1;
  return true;
}

/** Verification documents live in their own rows/keys so they never bloat the main database document. */
export async function putDoc(id: string, dataUrl: string): Promise<void> {
  const mode = storeMode();
  if (mode === "supabase") {
    const r = await sb("POST", "?on_conflict=key", { key: `doc:${id}`, value: dataUrl, ver: 0 }, "resolution=merge-duplicates,return=minimal");
    if (r.status >= 300) throw sbError(r);
    return;
  }
  if (mode === "upstash") return void (await cmd(["SET", `qf:doc:${id}`, dataUrl]));
  if (mode === "file") {
    const dir = path.join(path.dirname(FILE), "docs");
    fs.mkdirSync(dir, { recursive: true });
    return fs.writeFileSync(path.join(dir, `${id}.txt`), dataUrl);
  }
  (g.__qf_docs ??= {})[id] = dataUrl;
}

export async function getDoc(id: string): Promise<string | null> {
  const mode = storeMode();
  if (mode === "supabase") {
    const r = await sb("GET", `?key=${eq(`doc:${id}`)}&select=value`);
    if (r.status !== 200) throw sbError(r);
    return r.json?.[0]?.value ?? null;
  }
  if (mode === "upstash") return (await cmd(["GET", `qf:doc:${id}`])) as string | null;
  if (mode === "file") {
    try {
      return fs.readFileSync(path.join(path.dirname(FILE), "docs", `${id}.txt`), "utf8");
    } catch {
      return null;
    }
  }
  return g.__qf_docs?.[id] ?? null;
}
