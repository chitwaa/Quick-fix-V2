import * as fs from "fs";
import * as path from "path";
import type { Job, Payment, User, Worker, WalletTx } from "../shared/types";

export interface OtpRecord {
  code: string;
  expires: number;
  sent_at: number;
  attempts: number;
}

export interface DB {
  users: Record<string, User>;
  workers: Record<string, Worker>;
  jobs: Record<string, Job>;
  payments: Record<string, Payment>;
  walletTx: WalletTx[];
  otps: Record<string, OtpRecord>;
  settings: { commission_rate: number };
  seeded: boolean;
}

export const emptyDB = (): DB => ({
  users: {},
  workers: {},
  jobs: {},
  payments: {},
  walletTx: [],
  otps: {},
  settings: { commission_rate: Number(process.env.COMMISSION_RATE ?? 0.15) },
  seeded: false,
});

type Mode = "upstash" | "file" | "memory";

const upstashUrl = () => process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const upstashToken = () => process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

export function storeMode(): Mode {
  if (process.env.QF_STORE === "memory") return "memory";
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

export async function loadDB(): Promise<DB> {
  const mode = storeMode();
  let db: DB;
  let ver = 0;
  if (mode === "upstash") {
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
  versions.set(db, ver);
  return db;
}

/** Returns false when another request saved first; the caller should reload and retry. */
export async function saveDB(db: DB): Promise<boolean> {
  const mode = storeMode();
  const ver = versions.get(db) ?? 0;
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

/** Verification documents live in their own keys so they never bloat the main database document. */
export async function putDoc(id: string, dataUrl: string): Promise<void> {
  const mode = storeMode();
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
