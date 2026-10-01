import * as fs from "fs";
import * as path from "path";
import type { Job, PlatformTx, User, Worker } from "../shared/types";

/**
 * Storage layout
 * --------------
 * The app keeps ONE small "hot" document (`db`): accounts, technician profiles, settings, running totals and the jobs that
 * are still open. It is saved with compare-and-set, so simultaneous requests can never overwrite each other and money
 * moves atomically. Everything that grows without bound lives in its own rows instead, so the hot document stays
 * proportional to the number of accounts and open jobs, not to how long the platform has been running:
 *
 *   msg:<jobId>:<time>            chat messages
 *   led:<ownerId>:<time>:<id>     ledger entries (wallet / balance history)
 *   job:<id>, uj:<userId>:<time>:<jobId>   finished jobs, and a per-user index of them
 *   presence:<workerId>           a technician's live position (heartbeats never touch the hot document)
 *   doc:<id>                      uploaded verification documents
 *
 * Rows are written in two phases around the hot save: "before" (idempotent rows the save depends on, e.g. archiving a job
 * before it is removed from the hot document) and "after" (history that must only exist if the save succeeded).
 */

export interface Presence {
  lat: number;
  lng: number;
  at: number;
}

export interface RecentPayment {
  id: string;
  job_id: string;
  paid_at: number;
  worker_name: string;
  skill_name: string;
  total_amount: number;
  commission_amount: number;
  worker_payout_amount: number;
  payment_method: string;
}

/** Running totals, so the admin dashboard never has to scan history. */
export interface Stats {
  gmv: number;
  commission: number;
  payouts: number;
  jobs_paid: number;
  recent: RecentPayment[];
}

export interface LedgerEntry {
  id: string;
  kind: "earning" | "withdrawal" | "deposit" | "payment";
  amount: number;
  balance_after: number;
  job_id?: string;
  description: string;
  created_at: number;
}

export interface DB {
  users: Record<string, User>;
  workers: Record<string, Worker>;
  /** Open jobs, plus recently finished ones until they are archived. */
  jobs: Record<string, Job>;
  settings: { commission_rate: number };
  /** QuickFix's own money: how much commission admins have withdrawn so far, and the (newest first) withdrawal log. */
  platform: { withdrawn: number; tx: PlatformTx[] };
  stats: Stats;
  /** Data-model version, see server/seed.ts. */
  version: number;
  /** Live positions, loaded from their own rows alongside this document. Not part of the saved document. */
  presence: Record<string, Presence>;
}

export const emptyStats = (): Stats => ({ gmv: 0, commission: 0, payouts: 0, jobs_paid: 0, recent: [] });

export const emptyDB = (): DB => ({
  users: {},
  workers: {},
  jobs: {},
  settings: { commission_rate: Number(process.env.COMMISSION_RATE ?? 0.15) },
  platform: { withdrawn: 0, tx: [] },
  stats: emptyStats(),
  version: 0,
  presence: {},
});

/**
 * Storage backends, chosen from environment variables:
 *  - supabase: SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (free Postgres, recommended on Vercel)
 *  - file:     local development (.data/)
 *  - memory:   tests, or Vercel with nothing configured (state is lost on cold starts)
 */
type Mode = "supabase" | "file" | "memory";

const supabaseUrl = () => (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const supabaseKey = () => process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || "";

export function storeMode(): Mode {
  if (process.env.QF_STORE === "memory") return "memory";
  if (supabaseUrl() && supabaseKey()) return "supabase";
  if (process.env.VERCEL) return "memory";
  return "file";
}

const g = globalThis as unknown as {
  __qf_hot?: string;
  __qf_ver?: number;
  __qf_rows?: Map<string, string>;
  __qf_cache?: { ver: number; json: string };
};
const DATA_DIR = path.join(process.cwd(), ".data");
const HOT_FILE = path.join(DATA_DIR, "db.json");
const ROWS_FILE = path.join(DATA_DIR, "rows.json");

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

const enc = encodeURIComponent;
const eq = (v: string) => `eq.${enc(v)}`;
/** The first string after every string that starts with `prefix` (used by the memory and file stores). */
const rangeEnd = (prefix: string) => prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);

/**
 * A PostgREST pattern matching every key that starts with `prefix`. LIKE is used instead of `>=` / `<` ranges because
 * it is exact under any database collation (locale-aware orderings treat punctuation specially, which would make a
 * range return the wrong rows). `_` and `%` in the prefix are escaped so ids can't act as wildcards. The optional
 * `text_pattern_ops` index in supabase/schema.sql makes these prefix scans fast.
 */
const likePrefix = (prefix: string) => `like.${enc(prefix.replace(/[\\_%]/g, (m) => `\\${m}`))}*`;

/* ------------------------------------------------------------------- rows */

export interface ScanOpts {
  limit?: number;
  desc?: boolean;
  /** Only keys after this one (exclusive), for "messages since" style reads. */
  after?: string;
  /** Only rows written since this time (ms). Lets a scan skip stale rows without reading them (Supabase only). */
  updatedAfter?: number;
}

function memRows(): Map<string, string> {
  return (g.__qf_rows ??= new Map());
}

function fileRows(): Record<string, string> {
  try {
    return JSON.parse(fs.readFileSync(ROWS_FILE, "utf8"));
  } catch {
    return {};
  }
}
function writeFileRows(rows: Record<string, string>) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(ROWS_FILE, JSON.stringify(rows));
}

export async function rowGet(key: string): Promise<string | null> {
  const mode = storeMode();
  if (mode === "supabase") {
    const r = await sb("GET", `?key=${eq(key)}&select=value`);
    if (r.status !== 200) throw sbError(r);
    return r.json?.[0]?.value ?? null;
  }
  if (mode === "file") return fileRows()[key] ?? null;
  return memRows().get(key) ?? null;
}

/** Several rows by key in one round trip. Missing keys are simply absent from the result. */
export async function rowGetMany(keys: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!keys.length) return out;
  const mode = storeMode();
  if (mode === "supabase") {
    const list = keys.map((k) => `"${k.replace(/"/g, '\\"')}"`).join(",");
    const r = await sb("GET", `?key=in.(${enc(list)})&select=key,value`);
    if (r.status !== 200) throw sbError(r);
    for (const row of r.json ?? []) out.set(row.key, row.value);
    return out;
  }
  const all = mode === "file" ? fileRows() : null;
  for (const k of keys) {
    const v = all ? all[k] : memRows().get(k);
    if (v !== undefined) out.set(k, v);
  }
  return out;
}

export async function rowScan(prefix: string, opts: ScanOpts = {}): Promise<{ key: string; value: string }[]> {
  const limit = opts.limit ?? 1000;
  const mode = storeMode();
  if (mode === "supabase") {
    const after = (opts.after !== undefined ? `&key=gt.${enc(opts.after)}` : "") + (opts.updatedAfter !== undefined ? `&updated_at=gt.${enc(new Date(opts.updatedAfter).toISOString())}` : "");
    const r = await sb("GET", `?key=${likePrefix(prefix)}${after}&select=key,value&order=key.${opts.desc ? "desc" : "asc"}&limit=${limit}`);
    if (r.status !== 200) throw sbError(r);
    return r.json ?? [];
  }
  const entries: [string, string][] = mode === "file" ? Object.entries(fileRows()) : [...memRows().entries()];
  const end = rangeEnd(prefix);
  const hit = entries
    .filter(([k]) => (opts.after !== undefined ? k > opts.after : k >= prefix) && k < end)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  if (opts.desc) hit.reverse();
  return hit.slice(0, limit).map(([key, value]) => ({ key, value }));
}

export async function rowPutMany(entries: [string, string][]): Promise<void> {
  if (!entries.length) return;
  const mode = storeMode();
  if (mode === "supabase") {
    for (let i = 0; i < entries.length; i += 100) {
      const stamp = new Date().toISOString();
      const body = entries.slice(i, i + 100).map(([key, value]) => ({ key, value, ver: 0, updated_at: stamp }));
      const r = await sb("POST", "?on_conflict=key", body, "resolution=merge-duplicates,return=minimal");
      if (r.status >= 300) throw sbError(r);
    }
    return;
  }
  if (mode === "file") {
    const rows = fileRows();
    for (const [k, v] of entries) rows[k] = v;
    return writeFileRows(rows);
  }
  for (const [k, v] of entries) memRows().set(k, v);
}

export const rowPut = (key: string, value: string) => rowPutMany([[key, value]]);

/** Deletes every row whose key starts with `prefix`. */
export async function rowDeleteRange(prefix: string): Promise<void> {
  const mode = storeMode();
  if (mode === "supabase") {
    const r = await sb("DELETE", `?key=${likePrefix(prefix)}`, undefined, "return=minimal");
    if (r.status >= 300) throw sbError(r);
    return;
  }
  const end = rangeEnd(prefix);
  if (mode === "file") {
    const rows = fileRows();
    for (const k of Object.keys(rows)) if (k >= prefix && k < end) delete rows[k];
    return writeFileRows(rows);
  }
  for (const k of [...memRows().keys()]) if (k >= prefix && k < end) memRows().delete(k);
}

/* ----------------------------------------------- two-phase row writes (queued) */

export type RowOp = { put: string; value: string } | { del: string };
const queues = new WeakMap<DB, { before: RowOp[]; after: RowOp[] }>();

/**
 * Schedules a row write for this request. "before" rows are written just before the hot document is saved (they must be
 * idempotent, because a lost compare-and-set means the request runs again); "after" rows only once the save succeeded.
 */
export function queueRow(db: DB, when: "before" | "after", op: RowOp) {
  let q = queues.get(db);
  if (!q) queues.set(db, (q = { before: [], after: [] }));
  q[when].push(op);
}

export const queuedOps = (db: DB, when: "before" | "after"): RowOp[] => queues.get(db)?.[when] ?? [];

export async function flushRows(db: DB, when: "before" | "after") {
  const q = queues.get(db);
  if (!q?.[when].length) return;
  const ops = [...q[when]];
  // Keep order: a delete followed by a put of the same prefix must stay a delete then a put.
  let puts: [string, string][] = [];
  for (const op of ops) {
    if ("put" in op) puts.push([op.put, op.value]);
    else {
      await rowPutMany(puts);
      puts = [];
      await rowDeleteRange(op.del);
    }
  }
  await rowPutMany(puts);
  // Only now is the queue emptied: if a write above failed, the caller can flush again and every op (all idempotent) re-runs.
  q[when].length = 0;
}

/* ------------------------------------------------------------ public API */

/** A technician who has not sent a position for this long is simply not on the map; their row is not even read. */
const PRESENCE_MAX_AGE = 2 * 3600 * 1000;

async function loadPresence(now: number): Promise<Record<string, Presence>> {
  const out: Record<string, Presence> = {};
  for (const { key, value } of await rowScan("presence:", { limit: 5000, updatedAfter: now - PRESENCE_MAX_AGE })) {
    try {
      const p = JSON.parse(value) as Presence;
      if (now - p.at < PRESENCE_MAX_AGE) out[key.slice("presence:".length)] = p;
    } catch {
      /* skip a corrupt row */
    }
  }
  return out;
}

async function loadHot(): Promise<{ json: string | null; ver: number }> {
  const mode = storeMode();
  if (mode === "supabase") {
    // A tiny read of just the version: if this instance already holds that version, the (large) document isn't downloaded again.
    const probe = await sb("GET", `?key=${eq("db")}&select=ver`);
    if (probe.status !== 200) throw sbError(probe);
    const row = probe.json?.[0];
    if (!row) return { json: null, ver: 0 };
    const cached = g.__qf_cache;
    if (cached && cached.ver === Number(row.ver)) return { json: cached.json, ver: cached.ver };
    const full = await sb("GET", `?key=${eq("db")}&select=value,ver`);
    if (full.status !== 200) throw sbError(full);
    const r = full.json?.[0];
    if (!r) return { json: null, ver: 0 };
    g.__qf_cache = { ver: Number(r.ver), json: r.value };
    return { json: r.value, ver: Number(r.ver) };
  }
  if (mode === "file") {
    try {
      return { json: fs.readFileSync(HOT_FILE, "utf8"), ver: 0 };
    } catch {
      return { json: null, ver: 0 };
    }
  }
  return { json: g.__qf_hot ?? null, ver: g.__qf_ver ?? 0 };
}

export async function loadDB(): Promise<DB> {
  const now = Date.now();
  const [hot, presence] = await Promise.all([loadHot(), loadPresence(now)]);
  const db = hot.json ? (JSON.parse(hot.json) as DB) : emptyDB();
  db.platform ??= { withdrawn: 0, tx: [] };
  db.stats ??= emptyStats();
  db.presence = presence;
  versions.set(db, hot.ver);
  return db;
}

/** Returns false when another request saved first; the caller should reload and retry. */
export async function saveDB(db: DB): Promise<boolean> {
  const mode = storeMode();
  const ver = versions.get(db) ?? 0;
  const value = JSON.stringify({ ...db, presence: undefined });
  if (mode === "supabase") {
    if (ver === 0) {
      // First ever write: the insert fails with a unique violation if someone else got there first.
      const r = await sb("POST", "", { key: "db", value, ver: 1 }, "return=minimal");
      if (r.status === 409 || r.json?.code === "23505") return false;
      if (r.status >= 300) throw sbError(r);
      g.__qf_cache = { ver: 1, json: value };
      return true;
    }
    // Atomic compare-and-set: the row only updates if its version is still the one we read.
    const r = await sb("PATCH", `?key=${eq("db")}&ver=eq.${ver}`, { value, ver: ver + 1, updated_at: new Date().toISOString() }, "return=representation");
    if (r.status >= 300) throw sbError(r);
    const ok = Array.isArray(r.json) && r.json.length === 1;
    if (ok) g.__qf_cache = { ver: ver + 1, json: value };
    return ok;
  }
  if (mode === "file") {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(HOT_FILE, value);
    return true;
  }
  if ((g.__qf_ver ?? 0) !== ver) return false;
  g.__qf_hot = value;
  g.__qf_ver = ver + 1;
  return true;
}

/** Records a technician's live position. Written straight to its own row, so it never touches the hot document. */
export async function putPresence(workerId: string, p: Presence): Promise<void> {
  await rowPut(`presence:${workerId}`, JSON.stringify(p));
}

/** Verification documents live in their own rows so they never bloat the hot document. */
export const putDoc = (id: string, dataUrl: string) => rowPut(`doc:${id}`, dataUrl);
export const getDoc = (id: string) => rowGet(`doc:${id}`);

/** Test helper: how big the saved hot document is, in bytes. */
export const hotSize = () => (g.__qf_hot ?? "").length;
export const hotVersion = () => g.__qf_ver ?? 0;

/* ---- row key conventions ---- */

/** Fixed-width timestamps, so keys sort in time order. */
export const padTime = (t: number) => String(Math.max(0, Math.floor(t))).padStart(13, "0");
export const msgPrefix = (jobId: string) => `msg:${jobId}:`;
export const msgKey = (jobId: string, at: number) => `${msgPrefix(jobId)}${padTime(at)}`;
export const ledgerPrefix = (ownerId: string) => `led:${ownerId}:`;
export const ledgerKey = (ownerId: string, e: { created_at: number; id: string }) => `${ledgerPrefix(ownerId)}${padTime(e.created_at)}:${e.id}`;
export const jobRowKey = (jobId: string) => `job:${jobId}`;
export const userJobPrefix = (userId: string) => `uj:${userId}:`;

/** Adds an entry to someone's ledger once the request's save has succeeded. */
export function addLedger(db: DB, ownerId: string, entry: LedgerEntry) {
  queueRow(db, "after", { put: ledgerKey(ownerId, entry), value: JSON.stringify(entry) });
}

/** Ledger entries queued by this request for one owner, newest first (they aren't in the rows until the save lands). */
export function pendingLedger(db: DB, ownerId: string): LedgerEntry[] {
  const prefix = ledgerPrefix(ownerId);
  return queuedOps(db, "after")
    .filter((o): o is { put: string; value: string } => "put" in o && o.put.startsWith(prefix))
    .map((o) => JSON.parse(o.value) as LedgerEntry)
    .reverse();
}

/** The most recent ledger entries for an owner: this request's own first, then the stored ones. */
export async function recentLedger(db: DB, ownerId: string, limit: number): Promise<LedgerEntry[]> {
  const queued = pendingLedger(db, ownerId);
  const stored = (await rowScan(ledgerPrefix(ownerId), { desc: true, limit })).map((r) => JSON.parse(r.value) as LedgerEntry);
  return [...queued, ...stored].slice(0, limit);
}
