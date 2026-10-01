import { createHmac, randomBytes, scryptSync } from "crypto";
import type { ChatMessage, CustomerTx, Job, Payment, User, WalletTx, Worker } from "../shared/types";
import { archiveJob, finishedAt } from "./engine";
import { emptyStats, ledgerKey, msgKey, queueRow, type DB, type LedgerEntry } from "./store";
import { skillById } from "./skills";

/** Demo verification code. Real SMS is not connected yet, so every phone number verifies with this code. */
export const demoOtp = () => process.env.DEMO_OTP || "123456";

/** Current data-model version. Bumping it runs the matching step in `migrate`. */
const VERSION = 3;

export const hashCode = (code: string, salt: string) => scryptSync(code, salt, 32).toString("hex");

export function setLoginCode(user: User, code: string) {
  user.code_salt = randomBytes(12).toString("hex");
  user.code_hash = hashCode(code, user.code_salt);
  user.fail_count = 0;
  user.locked_until = undefined;
}

/** The shape of the data before version 3, when payments, history and chat all lived inside the one document. */
interface LegacyDB {
  payments?: Record<string, Payment>;
  walletTx?: WalletTx[];
  customerTx?: CustomerTx[];
  messages?: Record<string, ChatMessage[]>;
}

/**
 * v2 removed the simulated technicians and the SMS-popup login. Everything created before then was demo data
 * (bots, throwaway accounts without a login code), so it is cleared once, keeping only the commission setting.
 *
 * v3 split the single database row: payments, wallet history, chat, finished jobs and live positions moved into their
 * own rows, and running totals took their place. Existing data is carried over: nothing is lost, only relocated. Every
 * row written here has a deterministic key, so if two first requests race, they write identical rows.
 */
function migrate(db: DB, now: number): boolean {
  if (db.version >= VERSION) return false;
  const old = db as unknown as LegacyDB & Record<string, unknown>;

  if (db.version < 2) {
    db.users = {};
    db.workers = {};
    db.jobs = {};
    delete old.payments;
    delete old.walletTx;
    delete old.customerTx;
    delete old.messages;
    delete old.otps;
    delete old.seeded;
  }

  const payments = Object.values(old.payments ?? {}).sort((a, b) => a.paid_at - b.paid_at);
  const day = new Date(now).toISOString().slice(0, 10);

  // Running totals, rebuilt from the payments being moved.
  db.stats = emptyStats();
  for (const w of Object.values(db.workers)) {
    w.total_earned = 0;
    w.total_commission = 0;
    w.jobs_paid = 0;
    w.total_withdrawn = 0;
    w.today = undefined;
  }
  for (const p of payments) {
    db.stats.gmv += p.total_amount;
    db.stats.commission += p.commission_amount;
    db.stats.payouts += p.worker_payout_amount;
    db.stats.jobs_paid += 1;
    const w = db.workers[p.worker_id];
    if (w) {
      w.total_earned += p.worker_payout_amount;
      w.total_commission += p.commission_amount;
      w.jobs_paid += 1;
      if (new Date(p.paid_at).toISOString().slice(0, 10) === day) {
        w.today ??= { day, earnings: 0, commission: 0, jobs: 0 };
        w.today.earnings += p.worker_payout_amount;
        w.today.commission += p.commission_amount;
        w.today.jobs += 1;
      }
    }
  }
  const r2 = (n: number) => Math.round(n * 100) / 100;
  db.stats.gmv = r2(db.stats.gmv);
  db.stats.commission = r2(db.stats.commission);
  db.stats.payouts = r2(db.stats.payouts);
  for (const w of Object.values(db.workers)) {
    w.total_earned = r2(w.total_earned);
    w.total_commission = r2(w.total_commission);
    if (w.today) {
      w.today.earnings = r2(w.today.earnings);
      w.today.commission = r2(w.today.commission);
    }
  }
  db.stats.recent = payments
    .slice(-20)
    .reverse()
    .map((p) => ({
      id: p.id,
      job_id: p.job_id,
      paid_at: p.paid_at,
      worker_name: db.users[p.worker_id]?.full_name ?? "",
      skill_name: skillById(db.jobs[p.job_id]?.skill_id ?? "")?.name ?? "",
      total_amount: p.total_amount,
      commission_amount: p.commission_amount,
      worker_payout_amount: p.worker_payout_amount,
      payment_method: p.payment_method,
    }));

  // Payments live on their jobs now; customers get their own totals.
  for (const job of Object.values(db.jobs) as (Job & { payment_id?: string })[]) {
    if (job.payment_id) {
      job.payment = old.payments?.[job.payment_id];
      delete job.payment_id;
    }
    if (job.status === "paid" && job.payment) {
      const cu = db.users[job.customer_id];
      if (cu) {
        cu.trips = (cu.trips ?? 0) + 1;
        cu.spent = r2((cu.spent ?? 0) + job.payment.total_amount);
      }
    }
  }

  // Wallet history -> ledger rows.
  const ledger = (owner: string, e: LedgerEntry) => queueRow(db, "before", { put: ledgerKey(owner, e), value: JSON.stringify(e) });
  for (const t of old.walletTx ?? []) {
    ledger(t.worker_id, { id: t.id, kind: t.type, amount: t.amount, balance_after: t.balance_after, job_id: t.job_id || undefined, description: t.description, created_at: t.created_at });
    if (t.type === "withdrawal" && db.workers[t.worker_id]) db.workers[t.worker_id].total_withdrawn = r2(db.workers[t.worker_id].total_withdrawn - t.amount);
  }
  for (const t of old.customerTx ?? []) {
    ledger(t.user_id, { id: t.id, kind: t.type, amount: t.amount, balance_after: t.balance_after, job_id: t.job_id, description: t.description, created_at: t.created_at });
  }

  // Chat -> message rows, with per-job counts on the job.
  for (const [jobId, list] of Object.entries(old.messages ?? {})) {
    const job = db.jobs[jobId];
    if (job) job.msgs = { customer: 0, worker: 0, last_at: 0 };
    for (const m of list) {
      queueRow(db, "before", { put: msgKey(jobId, m.at), value: JSON.stringify(m) });
      if (job?.msgs) {
        job.msgs[m.from] += 1;
        job.msgs.last_at = Math.max(job.msgs.last_at, m.at);
      }
    }
  }

  // Live positions -> presence rows.
  db.presence ??= {};
  for (const w of Object.values(db.workers) as (Worker & { location?: { lat: number; lng: number }; location_at?: number })[]) {
    if (w.location) {
      const p = { lat: w.location.lat, lng: w.location.lng, at: w.location_at ?? now };
      db.presence[w.user_id] = p;
      queueRow(db, "before", { put: `presence:${w.user_id}`, value: JSON.stringify(p) });
    }
    delete w.location;
    delete w.location_at;
  }

  // Finished jobs -> their own rows.
  for (const job of Object.values(db.jobs)) {
    const done = finishedAt(job);
    if (done !== undefined) archiveJob(db, job, done);
  }

  delete old.payments;
  delete old.walletTx;
  delete old.customerTx;
  delete old.messages;
  db.version = VERSION;
  return true;
}

/**
 * Makes sure the admin account(s) exist. Configured by environment variables so the password stays out of the repo:
 *   ADMIN_EMAIL     one address, or several separated by commas
 *   ADMIN_PASSWORD  at least 10 characters (shared by all listed addresses; change it to rotate it)
 */
function ensureAdmins(db: DB, now: number): boolean {
  const emails = (process.env.ADMIN_EMAIL || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e));
  const password = process.env.ADMIN_PASSWORD || "";
  if (!emails.length || password.length < 10) return false;
  const fp = createHmac("sha256", process.env.SESSION_SECRET || "quickfix-dev-secret-change-me").update(password).digest("hex");
  let changed = false;
  for (const email of emails) {
    let user = Object.values(db.users).find((u) => u.email === email);
    if (user?.seed_fp === fp) continue;
    if (!user) {
      user = { id: `u_admin_${email.replace(/[^a-z0-9]/g, "")}`.slice(0, 40), phone: "", email, full_name: "QuickFix Admin", role: "admin", is_phone_verified: false, created_at: now };
      db.users[user.id] = user;
    }
    user.role = "admin";
    setLoginCode(user, password);
    user.seed_fp = fp;
    changed = true;
  }
  return changed;
}

/**
 * Makes sure the real, pre-verified welder exists. Configured by environment variables so the person's phone
 * number and login code stay out of the repository:
 *   SEED_WORKER_PHONE  e.g. 0977123456     SEED_WORKER_NAME  (optional)
 * They sign in like anyone else: phone number, then the demo code.
 */
function ensureVerifiedWelder(db: DB, now: number): boolean {
  const phoneRaw = process.env.SEED_WORKER_PHONE;
  if (!phoneRaw) return false;
  const phone = normalizeZm(phoneRaw);
  if (!phone) return false;

  let user = Object.values(db.users).find((u) => u.phone === phone);
  let changed = false;
  if (!user) {
    user = {
      id: "u_seed_welder",
      phone,
      full_name: process.env.SEED_WORKER_NAME || "Verified Welder",
      role: "worker",
      is_phone_verified: true,
      created_at: now,
    };
    db.users[user.id] = user;
    changed = true;
  }
  if (user.role !== "worker") return changed;
  if (!db.workers[user.id]) {
    const w: Worker = {
      user_id: user.id,
      bio: "Verified welder. Gates, burglar bars, frames and repairs.",
      years_experience: 5,
      national_id_number: "SEEDED",
      skill_ids: ["welder"],
      base_district: "Lusaka",
      verification_status: "verified",
      verified_at: now,
      is_available: false,
      wallet_balance: 0,
      average_rating: 0,
      total_ratings: 0,
      total_jobs_completed: 0,
      total_earned: 0,
      total_commission: 0,
      jobs_paid: 0,
      total_withdrawn: 0,
      docs: [],
    };
    db.workers[user.id] = w;
    changed = true;
  }
  return changed;
}

export function normalizeZm(input: unknown): string | undefined {
  let d = String(input ?? "").replace(/[^\d+]/g, "");
  if (d.startsWith("+")) d = d.slice(1);
  if (d.startsWith("260")) d = d.slice(3);
  else if (d.startsWith("0")) d = d.slice(1);
  return /^[79]\d{8}$/.test(d) ? `+260${d}` : undefined;
}

/** Runs on every request. Returns true when the database was changed and needs saving. */
export function ensureSeed(db: DB, now: number): boolean {
  const migrated = migrate(db, now);
  const welder = ensureVerifiedWelder(db, now);
  return ensureAdmins(db, now) || migrated || welder;
}
