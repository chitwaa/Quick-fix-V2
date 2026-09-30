import { createHmac, randomBytes, scryptSync } from "crypto";
import type { User, Worker } from "../shared/types";
import type { DB } from "./store";

/** Demo verification code. Real SMS is not connected yet, so every phone number verifies with this code. */
export const demoOtp = () => process.env.DEMO_OTP || "123456";

/** Current data-model version. Bumping it runs the matching step in `migrate`. */
const VERSION = 2;

export const hashCode = (code: string, salt: string) => scryptSync(code, salt, 32).toString("hex");

export function setLoginCode(user: User, code: string) {
  user.code_salt = randomBytes(12).toString("hex");
  user.code_hash = hashCode(code, user.code_salt);
  user.fail_count = 0;
  user.locked_until = undefined;
}

/**
 * v2 removed the simulated technicians and the SMS-popup login. Everything created before then was demo data
 * (bots, throwaway accounts without a login code), so it is cleared once, keeping only the commission setting.
 */
function migrate(db: DB): boolean {
  if (db.version >= VERSION) return false;
  db.users = {};
  db.workers = {};
  db.jobs = {};
  db.payments = {};
  db.walletTx = [];
  db.messages = {};
  delete (db as any).otps;
  delete (db as any).seeded;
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
  const migrated = migrate(db);
  const welder = ensureVerifiedWelder(db, now);
  return ensureAdmins(db, now) || migrated || welder;
}
