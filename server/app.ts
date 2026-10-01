import { createHmac, randomBytes, timingSafeEqual } from "crypto";
import type {
  ChatMessage,
  CustomerProfile,
  PlatformEarnings,
  Job,
  LatLng,
  Role,
  User,
  WalletSummary,
  Worker,
  WorkerDoc,
} from "../shared/types";
import { getDoc, loadDB, putDoc, saveDB, storeMode, type DB } from "./store";
import { demoOtp, ensureSeed, hashCode, normalizeZm, setLoginCode } from "./seed";
import { REQUIRED_DOCS, SKILLS, skillById } from "./skills";
import { haversineKm, round2 } from "./geo";
import {
  activeJobFor,
  busyWorkerIds,
  releaseJob,
  advanceAll,
  acceptJob,
  cfg,
  isOpen,
  jobView,
  isEligible,
  offerView,
  payJob,
} from "./engine";

export interface Req {
  method: string;
  path: string;
  query: Record<string, string>;
  body: any;
  headers: Record<string, string | undefined>;
}
export interface Res {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
const bad = (m: string) => new HttpError(400, m);

interface Ctx {
  db: DB;
  now: number;
  user?: User;
  /** A token was sent but is no longer valid (expired from inactivity). */
  expired?: boolean;
  params: Record<string, string>;
  query: Record<string, string>;
  body: any;
  dirty: boolean;
}

/* ---------------------------------------------------------------- auth */

const SECRET = () => process.env.SESSION_SECRET || "quickfix-dev-secret-change-me";
const b64 = (s: string) => Buffer.from(s).toString("base64url");

function signToken(uid: string, now: number): string {
  const payload = b64(JSON.stringify({ uid, exp: now + IDLE_MS() }));
  const sig = createHmac("sha256", SECRET()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

/** A session lasts this long without activity. The app refreshes it while the person is actually using it. */
const IDLE_MS = () => Number(process.env.SESSION_IDLE_MIN ?? 30) * 60_000;

function readToken(token: string | undefined, now: number): { uid: string; exp: number } | undefined {
  if (!token) return undefined;
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return undefined;
  const expect = createHmac("sha256", SECRET()).update(payload).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined;
  try {
    const { uid, exp } = JSON.parse(Buffer.from(payload, "base64url").toString());
    // Expired, or issued under the old long-lived policy (more than one idle window into the future): sign in again.
    if (!(exp > now) || exp - now > IDLE_MS() + 5000) return undefined;
    return { uid, exp };
  } catch {
    return undefined;
  }
}

export const normalizePhone = normalizeZm;

const publicUser = (u: User) => ({
  id: u.id,
  phone: u.phone,
  email: u.email,
  full_name: u.full_name,
  role: u.role,
});

/* ------------------------------------------------------------- helpers */

const uid = (p: string) => `${p}_${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;

function needUser(c: Ctx, role?: Role): User {
  if (!c.user) throw new HttpError(401, c.expired ? "You were signed out after a period of inactivity. Please sign in again." : "Please sign in");
  if (role && c.user.role !== role) throw new HttpError(403, `This area is for ${role}s`);
  return c.user;
}

function needWorker(c: Ctx): Worker {
  const u = needUser(c, "worker");
  const w = c.db.workers[u.id];
  if (!w) throw new HttpError(404, "Complete technician registration first");
  return w;
}

function loc(v: any): LatLng {
  const lat = Number(v?.lat);
  const lng = Number(v?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180)
    throw bad("Invalid location");
  return { lat, lng };
}

/**
 * Uploads are only ever real images or PDFs as base64 data URLs. The string is later placed into the admin's pages,
 * so anything else (quotes, tags, SVG, HTML, javascript:) is refused outright.
 */
const DATA_URL = /^data:(image\/(jpeg|jpg|png|webp|gif)|application\/pdf);base64,[A-Za-z0-9+/]+={0,2}$/;
const isUpload = (v: unknown): v is string => typeof v === "string" && v.length < 950_000 && DATA_URL.test(v);

const str = (v: unknown, max = 200) => String(v ?? "").trim().slice(0, max);

function walletSummary(db: DB, w: Worker): WalletSummary {
  const pays = Object.values(db.payments).filter((p) => p.worker_id === w.user_id);
  return {
    balance: w.wallet_balance,
    total_earned: round2(pays.reduce((s, p) => s + p.worker_payout_amount, 0)),
    total_commission: round2(pays.reduce((s, p) => s + p.commission_amount, 0)),
    jobs_paid: pays.length,
    total_withdrawn: round2(-db.walletTx.filter((t) => t.worker_id === w.user_id && t.type === "withdrawal").reduce((s, t) => s + t.amount, 0)),
    transactions: db.walletTx
      .filter((t) => t.worker_id === w.user_id)
      .sort((a, b) => b.created_at - a.created_at)
      .slice(0, 50),
  };
}

function workerCanSee(c: Ctx, job: Job) {
  const u = needUser(c);
  const ok = u.role === "admin" || job.customer_id === u.id || job.worker_id === u.id || isEligible(c.db, job, u.id, c.now);
  if (!ok) throw new HttpError(404, "Job not found");
}

function getJob(c: Ctx, id: string): Job {
  const job = c.db.jobs[id];
  if (!job) throw new HttpError(404, "Job not found");
  return job;
}

/* -------------------------------------------------------------- routes */

type Handler = (c: Ctx) => unknown | Promise<unknown>;
const routes: { method: string; re: RegExp; keys: string[]; h: Handler }[] = [];
function route(method: string, pattern: string, h: Handler) {
  const keys: string[] = [];
  const re = new RegExp(
    "^" +
      pattern.replace(/:([a-z_]+)/g, (_, k) => {
        keys.push(k);
        return "([^/]+)";
      }) +
      "/?$",
  );
  routes.push({ method, re, keys, h });
}

route("GET", "/api/health", (c) => ({ ok: true, store: storeMode() }));

route("GET", "/api/config", (c) => ({
  commission_rate: c.db.settings.commission_rate,
  search_window_sec: cfg().searchWindowMs / 1000,
  skills: SKILLS,
  required_docs: REQUIRED_DOCS,
}));

/* auth */

const MAX_FAILS = 5;
const LOCK_MS = 15 * 60_000;
const findByPhone = (db: DB, phone: string) => Object.values(db.users).find((u) => u.phone === phone);

/** Step 1: does this number already have an account? Decides between "enter your code" and "create account". */
route("POST", "/api/auth/lookup", (c) => {
  const phone = normalizePhone(c.body?.phone);
  if (!phone) throw bad("Enter a valid Zambian mobile number, e.g. 097 123 4567");
  const user = findByPhone(c.db, phone);
  return { phone, exists: !!user };
});

/** New account, tied to the phone number. The number is "verified" with the demo code (no SMS gateway yet). */
route("POST", "/api/auth/register", (c) => {
  const phone = normalizePhone(c.body?.phone);
  if (!phone) throw bad("Enter a valid Zambian mobile number");
  if (findByPhone(c.db, phone)) throw new HttpError(409, "This number already has an account. Sign in instead.");
  if (String(c.body?.code ?? "").trim() !== demoOtp()) throw bad("That code is not correct");
  const name = str(c.body?.name, 60);
  if (name.length < 2) throw bad("Please enter your name");
  const role: Role = c.body?.role === "worker" ? "worker" : "customer";
  const user: User = { id: uid("u"), phone, full_name: name, role, is_phone_verified: true, created_at: c.now };
  c.db.users[user.id] = user;
  c.dirty = true;
  return { token: signToken(user.id, c.now), user: publicUser(user) };
});

/** Checks a secret against a user's stored hash, counting failures and locking the account after too many. */
function checkSecret(c: Ctx, user: User | undefined, secret: string, wrong: () => Error) {
  if (!user || !user.code_hash || !user.code_salt) throw wrong();
  if (user.locked_until && user.locked_until > c.now) {
    throw new HttpError(429, `Too many wrong attempts. Try again in ${Math.ceil((user.locked_until - c.now) / 60_000)} min.`);
  }
  const given = hashCode(secret, user.code_salt);
  if (!timingSafeEqual(Buffer.from(given), Buffer.from(user.code_hash))) {
    user.fail_count = (user.fail_count ?? 0) + 1;
    if (user.fail_count >= MAX_FAILS) {
      user.locked_until = c.now + LOCK_MS;
      user.fail_count = 0;
    }
    c.dirty = true; // persisted even though this request fails (see handle())
    throw wrong();
  }
  if (user.fail_count || user.locked_until) {
    user.fail_count = 0;
    user.locked_until = undefined;
    c.dirty = true;
  }
}

route("POST", "/api/auth/login", (c) => {
  const phone = normalizePhone(c.body?.phone);
  if (!phone) throw bad("Invalid phone number");
  const user = findByPhone(c.db, phone);
  if (!user || user.role === "admin" || String(c.body?.code ?? "").trim() !== demoOtp()) throw bad("That code is not correct");
  return { token: signToken(user.id, c.now), user: publicUser(user) };
});

/** Admins sign in with an email address and password only. */
route("POST", "/api/auth/admin-login", (c) => {
  const email = str(c.body?.email, 120).toLowerCase();
  const user = Object.values(c.db.users).find((u) => u.role === "admin" && u.email === email);
  checkSecret(c, user, String(c.body?.password ?? ""), () => bad("Incorrect email or password"));
  return { token: signToken(user!.id, c.now), user: publicUser(user!) };
});

route("GET", "/api/me", (c) => {
  const u = needUser(c);
  return { user: publicUser(u) };
});

route("POST", "/api/me", (c) => {
  const u = needUser(c);
  const name = str(c.body?.full_name, 60);
  if (name.length < 2) throw bad("Please enter your name");
  u.full_name = name;
  c.dirty = true;
  return { user: publicUser(u) };
});

/* customer */

/** How far from the customer online technicians are drawn on the map. */
const SHOW_KM = 10;

/** Online, free technicians around a point, for the customer's map. Positions are rounded (~100 m) and ids are opaque. */
route("GET", "/api/nearby", (c) => {
  needUser(c);
  const skill = c.query.skill_id ? skillById(str(c.query.skill_id)) : undefined;
  if (c.query.skill_id && !skill) throw bad("Unknown service");
  const here = c.query.lat !== undefined && c.query.lng !== undefined ? loc({ lat: c.query.lat, lng: c.query.lng }) : undefined;
  const k = cfg();
  const busy = busyWorkerIds(c.db);
  const online = Object.values(c.db.workers).filter(
    (w) =>
      w.is_available &&
      w.verification_status === "verified" &&
      !busy.has(w.user_id) &&
      !!w.location &&
      !!w.location_at &&
      c.now - w.location_at <= k.heartbeatMs &&
      (!skill || w.skill_ids.includes(skill.id)),
  );
  const inRange = (w: Worker) => !here || haversineKm(w.location as LatLng, here) <= k.radiusKm;
  const tag = (id: string) => createHmac("sha256", SECRET()).update(`nearby:${id}`).digest("hex").slice(0, 10);
  const r3 = (n: number) => Math.round(n * 1000) / 1000;
  return {
    count: online.filter(inRange).length,
    technicians: online
      .filter((w) => !here || haversineKm(w.location as LatLng, here) <= SHOW_KM)
      .map((w) => ({ id: tag(w.user_id), lat: r3((w.location as LatLng).lat), lng: r3((w.location as LatLng).lng), skills: w.skill_ids, in_range: inRange(w) })),
  };
});

route("POST", "/api/jobs", (c) => {
  const u = needUser(c, "customer");
  const skill = skillById(str(c.body?.skill_id));
  if (!skill) throw bad("Choose a service");
  const description = str(c.body?.description, 300);
  if (description.length < 3) throw bad("Tell the technician what needs fixing");
  const existing = Object.values(c.db.jobs).find((j) => j.customer_id === u.id && isOpen(j.status));
  if (existing) throw new HttpError(409, "You already have an active request");
  const job: Job = {
    id: uid("job"),
    customer_id: u.id,
    skill_id: skill.id,
    description,
    address: str(c.body?.address, 160) || "Pinned location",
    location: loc(c.body?.location),
    status: "searching",
    quoted_price: skill.base_price,
    commission_rate_applied: c.db.settings.commission_rate,
    tried: [],
    created_at: c.now,
  };
  c.db.jobs[job.id] = job;
  c.dirty = true;
  advanceAll(c.db, c.now);
  return { job: jobView(c.db, job, c.now, "customer") };
});

route("GET", "/api/jobs/active", (c) => {
  const u = needUser(c, "customer");
  if (advanceAll(c.db, c.now)) c.dirty = true;
  const job = Object.values(c.db.jobs).find((j) => j.customer_id === u.id && isOpen(j.status));
  return { job: job ? jobView(c.db, job, c.now, "customer") : null };
});

route("GET", "/api/jobs", (c) => {
  const u = needUser(c, "customer");
  const jobs = Object.values(c.db.jobs)
    .filter((j) => j.customer_id === u.id && !isOpen(j.status))
    .sort((a, b) => b.created_at - a.created_at)
    .slice(0, 30)
    .map((j) => jobView(c.db, j, c.now, "customer"));
  return { jobs };
});

route("GET", "/api/jobs/:id", (c) => {
  const job = getJob(c, c.params.id);
  workerCanSee(c, job);
  if (advanceAll(c.db, c.now)) c.dirty = true;
  return { job: jobView(c.db, job, c.now, c.user!.role === "customer" ? "customer" : "worker") };
});

route("POST", "/api/jobs/:id/cancel", (c) => {
  const u = needUser(c, "customer");
  const job = getJob(c, c.params.id);
  if (job.customer_id !== u.id) throw new HttpError(404, "Job not found");
  if (!["searching", "unmatched", "negotiating", "accepted", "arrived"].includes(job.status)) throw bad("This job can no longer be cancelled");
  job.status = "cancelled";
  job.cancelled_at = c.now;
  job.cancel_reason = str(c.body?.reason, 120) || "Cancelled by customer";
  c.dirty = true;
  return { job: jobView(c.db, job, c.now, "customer") };
});

route("POST", "/api/jobs/:id/retry", (c) => {
  const u = needUser(c, "customer");
  const job = getJob(c, c.params.id);
  if (job.customer_id !== u.id) throw new HttpError(404, "Job not found");
  if (job.status !== "unmatched") throw bad("Nothing to retry");
  job.status = "searching";
  job.tried = [];
  job.search_started_at = c.now;
  c.dirty = true;
  advanceAll(c.db, c.now);
  return { job: jobView(c.db, job, c.now, "customer") };
});

route("POST", "/api/jobs/:id/pay", (c) => {
  const u = needUser(c, "customer");
  const job = getJob(c, c.params.id);
  if (job.customer_id !== u.id) throw new HttpError(404, "Job not found");
  if (advanceAll(c.db, c.now)) c.dirty = true;
  if (job.status !== "completed") throw bad("This job is not ready for payment");
  const total = job.final_price ?? job.quoted_price;
  const balance = u.wallet_balance ?? 0;
  if (balance < total) throw bad(`Your QuickFix balance is K${balance.toFixed(2)}. Top up K${round2(total - balance).toFixed(2)} to pay.`);
  u.wallet_balance = round2(balance - total);
  c.db.customerTx.push({
    id: uid("ctx"),
    user_id: u.id,
    type: "payment",
    amount: -total,
    balance_after: u.wallet_balance,
    job_id: job.id,
    description: `${skillById(job.skill_id)?.name ?? "Service"} job paid`,
    created_at: c.now,
  });
  payJob(c.db, job, c.now);
  c.dirty = true;
  return { job: jobView(c.db, job, c.now, "customer") };
});

route("POST", "/api/jobs/:id/rate", (c) => {
  const u = needUser(c, "customer");
  const job = getJob(c, c.params.id);
  if (job.customer_id !== u.id) throw new HttpError(404, "Job not found");
  if (job.status !== "paid" || job.rating) throw bad("You can't rate this job");
  const stars = Math.round(Number(c.body?.rating));
  if (!(stars >= 1 && stars <= 5)) throw bad("Rating must be 1 to 5");
  job.rating = stars;
  job.review = str(c.body?.review, 300);
  const w = c.db.workers[job.worker_id as string];
  if (w) {
    const total = w.average_rating * w.total_ratings + stars;
    w.total_ratings += 1;
    w.average_rating = round2(total / w.total_ratings);
  }
  c.dirty = true;
  return { job: jobView(c.db, job, c.now, "customer") };
});

/* chat */

const CHAT_STATES: Job["status"][] = ["negotiating", "accepted", "arrived", "in_progress", "completed"];

/** Everything goes through QuickFix: phone numbers, emails and messaging apps are hidden so deals can't move off-platform. */
export const maskContacts = (t: string) =>
  t
    .replace(/\+?\d[\d\s().-]{6,}\d/g, "[number hidden]")
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "[email hidden]")
    .replace(/\b(whats\s?app|telegram|signal|viber|imo)\b/gi, "[app hidden]");

function chatSide(c: Ctx, job: Job): "customer" | "worker" {
  const u = needUser(c);
  if (u.id === job.customer_id) return "customer";
  if (u.id === job.worker_id) return "worker";
  throw new HttpError(404, "Job not found");
}

route("GET", "/api/jobs/:id/messages", (c) => {
  const job = getJob(c, c.params.id);
  const me = chatSide(c, job);
  const after = Number(c.query.after) || 0;
  const messages = (c.db.messages[job.id] ?? []).filter((m) => m.at > after).map((m) => ({ ...m, mine: m.from === me }));
  return { messages };
});

route("POST", "/api/jobs/:id/messages", (c) => {
  const job = getJob(c, c.params.id);
  const me = chatSide(c, job);
  if (!CHAT_STATES.includes(job.status)) throw bad("Chat opens once a technician accepts the job");
  const text = maskContacts(str(c.body?.text, 500));
  if (!text) throw bad("Write a message first");
  const list = (c.db.messages[job.id] ??= []);
  const msg: ChatMessage = { id: uid("m"), from: me, text, at: Math.max(c.now, (list[list.length - 1]?.at ?? 0) + 1) };
  list.push(msg);
  if (list.length > 200) list.splice(0, list.length - 200);
  c.dirty = true;
  return { message: { ...msg, mine: true } };
});

/* customer wallet: simulated deposits and withdrawals, payments come out of this balance */

/** Money the customer has agreed to pay for jobs that are under way or finished but not yet paid. */
function heldFor(db: DB, userId: string): number {
  const live: Job["status"][] = ["negotiating", "accepted", "arrived", "in_progress", "completed"];
  return round2(
    Object.values(db.jobs)
      .filter((j) => j.customer_id === userId && live.includes(j.status))
      .reduce((s, j) => s + (j.agreed_price ?? (j.status === "completed" ? j.quoted_price : 0)), 0),
  );
}

function customerProfile(db: DB, u: User): CustomerProfile {
  const jobs = Object.values(db.jobs).filter((j) => j.customer_id === u.id && j.status === "paid");
  return {
    user: { id: u.id, phone: u.phone, full_name: u.full_name },
    joined: u.created_at,
    balance: u.wallet_balance ?? 0,
    held: heldFor(db, u.id),
    trips: jobs.length,
    spent: round2(jobs.reduce((s, j) => s + (db.payments[j.payment_id ?? ""]?.total_amount ?? 0), 0)),
    transactions: db.customerTx.filter((t) => t.user_id === u.id).reverse().slice(0, 40), // newest first (the log is append-only)
  };
}

route("GET", "/api/customer/profile", (c) => customerProfile(c.db, needUser(c, "customer")));

route("POST", "/api/customer/deposit", (c) => {
  const u = needUser(c, "customer");
  const { amount, provider, to } = moneyArgs(c, "deposit");
  if (amount > 10_000) throw bad("The maximum single deposit is K10,000");
  if ((u.wallet_balance ?? 0) + amount > 50_000) throw bad("Your account can hold at most K50,000");
  u.wallet_balance = round2((u.wallet_balance ?? 0) + amount);
  const reference = `DP-${Math.floor(Math.random() * 9e8 + 1e8)}`;
  c.db.customerTx.push({ id: uid("ctx"), user_id: u.id, type: "deposit", amount, balance_after: u.wallet_balance, description: `Deposit from ${provider} ${to} (${reference}, simulated)`, created_at: c.now });
  c.dirty = true;
  return { ok: true, reference, ...customerProfile(c.db, u) };
});

route("POST", "/api/customer/withdraw", (c) => {
  const u = needUser(c, "customer");
  const { amount, provider, to } = moneyArgs(c, "withdrawal");
  const held = heldFor(c.db, u.id);
  const available = round2((u.wallet_balance ?? 0) - held);
  if (amount > available) throw bad(held > 0 ? `K${held} is set aside for your current job. You can withdraw up to K${Math.max(0, available)}.` : "That is more than your QuickFix balance");
  u.wallet_balance = round2((u.wallet_balance ?? 0) - amount);
  const reference = `WD-${Math.floor(Math.random() * 9e8 + 1e8)}`;
  c.db.customerTx.push({ id: uid("ctx"), user_id: u.id, type: "withdrawal", amount: -amount, balance_after: u.wallet_balance, description: `Withdrawal to ${provider} ${to} (${reference}, simulated)`, created_at: c.now });
  c.dirty = true;
  return { ok: true, reference, ...customerProfile(c.db, u) };
});

/* worker */

route("POST", "/api/worker/apply", async (c) => {
  const u = needUser(c, "worker");
  const b = c.body || {};
  const existing = c.db.workers[u.id];
  if (existing && existing.verification_status !== "rejected" && existing.verification_status !== "none")
    throw bad("You have already applied");
  const name = str(b.full_name, 60);
  const nrc = str(b.national_id_number, 30);
  const skillIds: string[] = (Array.isArray(b.skill_ids) ? b.skill_ids : []).filter((s: string) => skillById(s));
  if (name.length < 2) throw bad("Full name is required");
  if (!nrc) throw bad("NRC number is required");
  if (!skillIds.length) throw bad("Select at least one trade");
  const kinPhone = normalizePhone(b.next_of_kin?.phone);
  const kinName = str(b.next_of_kin?.name, 60);
  const kinRel = str(b.next_of_kin?.relationship, 30);
  if (kinName.length < 2 || !kinRel) throw bad("Next of kin: enter their full name and relationship");
  if (!kinPhone) throw bad("Next of kin: enter a valid Zambian mobile number");
  if (kinPhone === u.phone) throw bad("Next of kin must have a different phone number from yours");
  const docsIn: Record<string, { name?: string; dataUrl?: string }[] | { name?: string; dataUrl?: string }> = b.docs || {};
  const docs: WorkerDoc[] = [];
  for (const def of REQUIRED_DOCS) {
    const raw = docsIn[def.type];
    const given = (Array.isArray(raw) ? raw : raw ? [raw] : []).filter((d) => d?.dataUrl !== undefined && d?.dataUrl !== null && d?.dataUrl !== "");
    if (given.some((d) => !isUpload(d.dataUrl))) throw bad(`${def.label}: please upload a JPG, PNG or PDF`);
    const items = given;
    if (!items.length) {
      if (def.required) throw bad(`Missing document: ${def.label}`);
      continue;
    }
    for (const item of items.slice(0, 4)) {
      const id = uid("doc");
      await putDoc(id, item.dataUrl as string);
      docs.push({ id, type: def.type, label: def.label, review_status: "pending", submitted_at: c.now });
    }
  }
  u.full_name = name;
  c.db.workers[u.id] = {
    user_id: u.id,
    bio: str(b.bio, 500),
    years_experience: Math.max(0, Math.min(60, Number(b.years_experience) || 0)),
    national_id_number: nrc,
    skill_ids: skillIds,
    base_district: str(b.city, 60) || "Lusaka",
    verification_status: "pending",
    applied_at: c.now,
    is_available: false,
    wallet_balance: existing?.wallet_balance ?? 0,
    average_rating: 0,
    total_ratings: 0,
    total_jobs_completed: 0,
    docs,
    next_of_kin: { name: kinName, relationship: kinRel, phone: kinPhone },
    details: {
      email: str(b.email, 120),
      dob: str(b.dob, 20),
      address: str(b.address, 200),
      province: str(b.province, 40),
      city: str(b.city, 60),
      service_areas: str(b.service_areas, 160),
      skills_text: str(b.skills_text, 200),
      rates: str(b.rates, 120),
      previous_work: str(b.previous_work, 600),
    },
  };
  c.dirty = true;
  return { ok: true, verification_status: "pending" };
});

route("GET", "/api/worker/state", (c) => {
  const u = needUser(c, "worker");
  const w = c.db.workers[u.id];
  if (!w) return { user: publicUser(u), worker: null };
  if (advanceAll(c.db, c.now)) c.dirty = true;
  const active = activeJobFor(c.db, u.id);
  const offerJob = Object.values(c.db.jobs)
    .filter((j) => isEligible(c.db, j, u.id, c.now))
    .sort((a, b) => a.created_at - b.created_at)[0];
  const startOfDay = new Date(c.now);
  startOfDay.setHours(0, 0, 0, 0);
  const today = Object.values(c.db.payments).filter((p) => p.worker_id === u.id && p.paid_at >= startOfDay.getTime());
  return {
    user: publicUser(u),
    worker: { ...w, docs: w.docs.map(({ id, type, label, review_status, rejection_reason }) => ({ id, type, label, review_status, rejection_reason })) },
    now: c.now,
    active_job: active ? jobView(c.db, active, c.now, "worker") : null,
    offer: offerJob ? offerView(c.db, offerJob, w, c.now) : null,
    today: {
      earnings: round2(today.reduce((s, p) => s + p.worker_payout_amount, 0)),
      commission: round2(today.reduce((s, p) => s + p.commission_amount, 0)),
      jobs: today.length,
    },
    config: { commission_rate: c.db.settings.commission_rate },
  };
});

route("POST", "/api/worker/availability", (c) => {
  const w = needWorker(c);
  const online = !!c.body?.online;
  if (online) {
    if (w.verification_status !== "verified") throw new HttpError(403, "Your documents must be verified before you can go online");
    w.location = loc(c.body?.location);
    w.location_at = c.now;
    w.is_available = true;
  } else {
    if (activeJobFor(c.db, w.user_id)) throw bad("Finish your current job before going offline");
    w.is_available = false;
  }
  c.dirty = true;
  return { is_available: w.is_available };
});

route("POST", "/api/worker/location", (c) => {
  const w = needWorker(c);
  w.location = loc(c.body);
  w.location_at = c.now;
  c.dirty = true;
  advanceAll(c.db, c.now);
  return { ok: true };
});

route("POST", "/api/worker/jobs/:id/accept", (c) => {
  const w = needWorker(c);
  const job = getJob(c, c.params.id);
  advanceAll(c.db, c.now);
  // First to accept wins. Saves are compare-and-set, so if two technicians tap at once only one save lands and the other sees this.
  if (job.status === "unmatched" || job.status === "cancelled") throw new HttpError(409, "This request is no longer available");
  if (job.status !== "searching") throw new HttpError(409, "Another technician accepted this job first");
  if (!isEligible(c.db, job, w.user_id, c.now)) throw new HttpError(409, "This request is no longer available to you");
  if (activeJobFor(c.db, w.user_id)) throw bad("You already have an active job");
  const start = c.body?.location ? loc(c.body.location) : w.location;
  if (start) {
    w.location = start;
    w.location_at = c.now;
  }
  acceptJob(c.db, job, w.user_id, start, c.now);
  c.dirty = true;
  return { job: jobView(c.db, job, c.now, "worker") };
});

route("POST", "/api/worker/jobs/:id/decline", (c) => {
  const w = needWorker(c);
  const job = getJob(c, c.params.id);
  if (job.status !== "searching") return { ok: true };
  if (!job.tried.includes(w.user_id)) job.tried.push(w.user_id);
  advanceAll(c.db, c.now);
  c.dirty = true;
  return { ok: true };
});

function workerJob(c: Ctx, from: Job["status"][]) {
  const w = needWorker(c);
  const job = getJob(c, c.params.id);
  if (job.worker_id !== w.user_id) throw new HttpError(404, "Job not found");
  advanceAll(c.db, c.now);
  if (!from.includes(job.status)) throw bad(`Job is ${job.status.replace("_", " ")}`);
  c.dirty = true;
  return { w, job };
}

/* ---- price negotiation: the starting price is the minimum; both sides must agree on the final one, then it is locked ---- */

function partyOf(c: Ctx, job: Job): "customer" | "worker" {
  return chatSide(c, job);
}

/**
 * A price can only be agreed if the customer's available balance covers it. Agreeing then sets that amount aside for
 * the job (see heldFor), so the technician knows the money is there before they travel.
 */
function assertCovers(c: Ctx, job: Job, price: number, asking: "customer" | "worker") {
  const available = round2((c.db.users[job.customer_id]?.wallet_balance ?? 0) - heldFor(c.db, job.customer_id));
  if (available >= price) return;
  const short = round2(price - available).toFixed(2);
  throw bad(
    asking === "customer"
      ? `Top up K${short} to agree on K${price}. Your available balance is K${Math.max(0, available).toFixed(2)}.`
      : `The customer's balance doesn't cover K${price} right now. Ask them to top up K${short} first.`,
  );
}

function agree(job: Job, price: number, now: number) {
  job.agreed_price = price;
  job.final_price = price;
  job.price_agreed_at = now;
  job.proposal = undefined;
}

route("POST", "/api/jobs/:id/price/propose", (c) => {
  const job = getJob(c, c.params.id);
  const me = partyOf(c, job);
  advanceAll(c.db, c.now);
  if (job.status !== "negotiating") throw bad("Prices can only be discussed right after a technician accepts");
  if (job.agreed_price !== undefined) throw bad("The price is already agreed and can't be changed");
  const price = round2(Number(c.body?.price));
  const max = round2(job.quoted_price * 3);
  if (!Number.isFinite(price) || price < job.quoted_price) throw bad(`The price can't be lower than the starting price of K${job.quoted_price}`);
  if (price > max) throw bad(`The price can be at most K${max} (3 times the starting price)`);
  // A customer only puts forward a price they can pay, so every proposal on the table is one that could be agreed.
  if (me === "customer") assertCovers(c, job, price, "customer");
  // Proposing exactly what the other person already proposed is the same as accepting it.
  if (job.proposal && job.proposal.by !== me && job.proposal.price === price) {
    assertCovers(c, job, price, me);
    agree(job, price, c.now);
  } else job.proposal = { price, by: me, at: c.now };
  c.dirty = true;
  return { job: jobView(c.db, job, c.now, me) };
});

route("POST", "/api/jobs/:id/price/accept", (c) => {
  const job = getJob(c, c.params.id);
  const me = partyOf(c, job);
  advanceAll(c.db, c.now);
  if (job.status !== "negotiating") throw bad("Prices can only be discussed right after a technician accepts");
  if (job.agreed_price !== undefined) throw bad("The price is already agreed");
  if (!job.proposal) throw bad("There is no price proposal to accept");
  if (job.proposal.by === me) throw bad("The other person has to accept your proposal");
  assertCovers(c, job, job.proposal.price, me);
  agree(job, job.proposal.price, c.now);
  c.dirty = true;
  return { job: jobView(c.db, job, c.now, me) };
});

/** Once the price is agreed the technician confirms it and starts travelling. */
route("POST", "/api/worker/jobs/:id/depart", (c) => {
  const { w, job } = workerJob(c, ["negotiating"]);
  if (job.agreed_price === undefined) throw bad("Agree a price with the customer first");
  const start = c.body?.location ? loc(c.body.location) : w.location;
  if (start) {
    w.location = start;
    w.location_at = c.now;
  }
  job.status = "accepted";
  job.departed_at = c.now;
  job.worker_start = start ?? job.location;
  return { job: jobView(c.db, job, c.now, "worker") };
});

/** The technician can't agree with the customer: the request goes back out to the other technicians. */
route("POST", "/api/worker/jobs/:id/release", (c) => {
  const { w, job } = workerJob(c, ["negotiating"]);
  void w;
  releaseJob(c.db, job, c.now);
  advanceAll(c.db, c.now);
  return { ok: true };
});

route("POST", "/api/worker/jobs/:id/arrived", (c) => {
  const { job } = workerJob(c, ["accepted"]);
  job.status = "arrived";
  job.arrived_at = c.now;
  return { job: jobView(c.db, job, c.now, "worker") };
});

route("POST", "/api/worker/jobs/:id/start", (c) => {
  const { job } = workerJob(c, ["accepted", "arrived"]);
  job.status = "in_progress";
  job.arrived_at = job.arrived_at ?? c.now;
  job.started_at = c.now;
  return { job: jobView(c.db, job, c.now, "worker") };
});

route("POST", "/api/worker/jobs/:id/complete", (c) => {
  const { w, job } = workerJob(c, ["in_progress"]);
  job.final_price = job.agreed_price ?? job.quoted_price;
  job.status = "completed";
  job.completed_at = c.now;
  w.total_jobs_completed += 1;
  return { job: jobView(c.db, job, c.now, "worker") };
});

route("GET", "/api/worker/wallet", (c) => {
  const w = needWorker(c);
  return walletSummary(c.db, w);
});

const PROVIDERS = ["MTN MoMo", "Airtel Money", "Zamtel Kwacha"];
const MIN_MONEY = 10;

/** Validates the amount / provider / number the user typed for a simulated deposit or withdrawal. */
function moneyArgs(c: Ctx, verb: string) {
  const amount = round2(Number(c.body?.amount));
  const provider = PROVIDERS.includes(c.body?.provider) ? (c.body.provider as string) : undefined;
  const to = normalizePhone(c.body?.phone);
  if (!provider) throw bad("Choose a mobile money provider");
  if (!to) throw bad("Enter a valid mobile money number");
  if (!Number.isFinite(amount) || amount < MIN_MONEY) throw bad(`The minimum ${verb} is K${MIN_MONEY}`);
  return { amount, provider, to };
}

/** Simulated payout: the wallet is debited immediately; no real money moves yet. */
route("POST", "/api/worker/withdraw", (c) => {
  const w = needWorker(c);
  const { amount, provider, to } = moneyArgs(c, "withdrawal");
  if (amount > w.wallet_balance) throw bad("That is more than your wallet balance");
  w.wallet_balance = round2(w.wallet_balance - amount);
  const reference = `WD-${Math.floor(Math.random() * 9e8 + 1e8)}`;
  c.db.walletTx.push({
    id: uid("tx"),
    worker_id: w.user_id,
    type: "withdrawal",
    amount: -amount,
    balance_after: w.wallet_balance,
    job_id: "",
    description: `Withdrawal to ${provider} ${to} (${reference}, simulated)`,
    created_at: c.now,
  });
  c.dirty = true;
  return { ok: true, reference, ...walletSummary(c.db, w) };
});

/* profile photo: the picture uploaded at registration is what customers see */

async function photoOf(c: Ctx, workerId: string): Promise<string | null> {
  const w = c.db.workers[workerId];
  const doc = w && [...w.docs].reverse().find((d) => d.type === "profilePhoto");
  return doc ? getDoc(doc.id) : null;
}

route("GET", "/api/workers/:id/photo", async (c) => {
  const u = needUser(c);
  const id = c.params.id;
  const related =
    u.role === "admin" ||
    u.id === id ||
    Object.values(c.db.jobs).some((j) => j.customer_id === u.id && j.worker_id === id);
  if (!related) throw new HttpError(404, "Photo not found");
  const data = await photoOf(c, id);
  if (!data) throw new HttpError(404, "No photo");
  return { data_url: data };
});

route("POST", "/api/worker/photo", async (c) => {
  const w = needWorker(c);
  const dataUrl = c.body?.dataUrl;
  if (!isUpload(dataUrl) || dataUrl.startsWith("data:application/")) throw bad("Choose a JPG or PNG photo under 700 KB");
  const id = uid("doc");
  await putDoc(id, dataUrl);
  w.docs = w.docs.filter((d) => d.type !== "profilePhoto");
  w.docs.push({ id, type: "profilePhoto", label: "Profile Photo", review_status: w.verification_status === "verified" ? "approved" : "pending", submitted_at: c.now });
  c.dirty = true;
  return { ok: true };
});

route("GET", "/api/worker/history", (c) => {
  const w = needWorker(c);
  const jobs = Object.values(c.db.jobs)
    .filter((j) => j.worker_id === w.user_id && (j.status === "paid" || j.status === "cancelled"))
    .sort((a, b) => b.created_at - a.created_at)
    .slice(0, 30)
    .map((j) => jobView(c.db, j, c.now, "worker"));
  return { jobs };
});

/* admin */

/** What QuickFix itself has earned (its commission), less what admins have already taken out. */
function platformEarnings(db: DB): PlatformEarnings {
  const total = round2(Object.values(db.payments).reduce((s, p) => s + p.commission_amount, 0));
  return { total_commission: total, withdrawn: db.platform.withdrawn, available: round2(total - db.platform.withdrawn), transactions: db.platform.tx.slice(0, 30) };
}

/** Simulated payout of QuickFix's commission to an admin's mobile money. Nothing real moves. */
route("POST", "/api/admin/withdraw", (c) => {
  const me = needUser(c, "admin");
  const { amount, provider, to } = moneyArgs(c, "withdrawal");
  const e = platformEarnings(c.db);
  if (amount > e.available) throw bad(`Only K${e.available.toFixed(2)} of commission is available to withdraw`);
  c.db.platform.withdrawn = round2(c.db.platform.withdrawn + amount);
  const reference = `PW-${Math.floor(Math.random() * 9e8 + 1e8)}`;
  c.db.platform.tx.unshift({
    id: uid("ptx"),
    admin_id: me.id,
    admin_name: me.full_name,
    amount,
    provider,
    phone: to,
    reference,
    balance_after: round2(e.available - amount),
    created_at: c.now,
  });
  c.db.platform.tx.length = Math.min(c.db.platform.tx.length, 200);
  c.dirty = true;
  return { ok: true, reference, earnings: platformEarnings(c.db) };
});

route("GET", "/api/admin/overview", (c) => {
  needUser(c, "admin");
  if (advanceAll(c.db, c.now)) c.dirty = true;
  const pays = Object.values(c.db.payments);
  const realWorkers = Object.values(c.db.workers);
  const applications = realWorkers
    .filter((w) => w.verification_status !== "none")
    .sort((a, b) => (b.applied_at ?? 0) - (a.applied_at ?? 0))
    .map((w) => ({
      user_id: w.user_id,
      name: c.db.users[w.user_id]?.full_name,
      phone: c.db.users[w.user_id]?.phone,
      skills: w.skill_ids.map((s) => skillById(s)?.name),
      status: w.verification_status,
      applied_at: w.applied_at,
      nrc: w.national_id_number,
      bio: w.bio,
      years_experience: w.years_experience,
      next_of_kin: w.next_of_kin,
      city: w.base_district,
      has_photo: w.docs.some((d) => d.type === "profilePhoto"),
      docs: w.docs.map(({ id, type, label, review_status }) => ({ id, type, label, review_status })),
    }));
  return {
    commission_rate: c.db.settings.commission_rate,
    earnings: platformEarnings(c.db),
    stats: {
      gmv: round2(pays.reduce((s, p) => s + p.total_amount, 0)),
      commission_earned: round2(pays.reduce((s, p) => s + p.commission_amount, 0)),
      commission_available: platformEarnings(c.db).available,
      worker_payouts: round2(pays.reduce((s, p) => s + p.worker_payout_amount, 0)),
      customer_balances: round2(Object.values(c.db.users).reduce((s, u) => s + (u.role === "customer" ? u.wallet_balance ?? 0 : 0), 0)),
      wallet_liability: round2(Object.values(c.db.workers).reduce((s, w) => s + Math.max(0, w.wallet_balance), 0)),
      withdrawn: round2(-c.db.walletTx.filter((t) => t.type === "withdrawal").reduce((s, t) => s + t.amount, 0)),
      jobs_paid: pays.length,
      jobs_active: Object.values(c.db.jobs).filter((j) => isOpen(j.status)).length,
      customers: Object.values(c.db.users).filter((u) => u.role === "customer").length,
      workers_verified: realWorkers.filter((w) => w.verification_status === "verified").length,
      workers_pending: realWorkers.filter((w) => w.verification_status === "pending").length,
      // "online" means reachable right now: switched on AND sending a fresh location
      workers_online: realWorkers.filter((w) => w.is_available && !!w.location_at && c.now - w.location_at <= cfg().heartbeatMs).length,
    },
    applications,
    recent_payments: pays
      .sort((a, b) => b.paid_at - a.paid_at)
      .slice(0, 15)
      .map((p) => ({
        ...p,
        worker: c.db.users[p.worker_id]?.full_name,
        skill: skillById(c.db.jobs[p.job_id]?.skill_id ?? "")?.name,
      })),
  };
});

/** One applicant with everything they submitted and every document inline, so a reviewer never has to open files one by one. */
route("GET", "/api/admin/applications/:id", async (c) => {
  needUser(c, "admin");
  const w = c.db.workers[c.params.id];
  const u = c.db.users[c.params.id];
  if (!w || !u) throw new HttpError(404, "Applicant not found");
  const docs = await Promise.all(
    w.docs.map(async (d) => ({
      id: d.id,
      type: d.type,
      label: d.label,
      review_status: d.review_status,
      submitted_at: d.submitted_at,
      data_url: (await getDoc(d.id)) ?? "",
    })),
  );
  return {
    user_id: u.id,
    application_id: `TECH-${new Date(w.applied_at ?? u.created_at).getFullYear()}-${u.id.slice(-5).toUpperCase()}`,
    name: u.full_name,
    phone: u.phone,
    status: w.verification_status,
    rejection_reason: w.rejection_reason,
    applied_at: w.applied_at,
    verified_at: w.verified_at,
    nrc: w.national_id_number,
    years_experience: w.years_experience,
    bio: w.bio,
    trades: w.skill_ids.map((s) => skillById(s)?.name ?? s),
    base_district: w.base_district,
    next_of_kin: w.next_of_kin,
    details: w.details,
    required_docs: REQUIRED_DOCS.filter((d) => d.required).map((d) => d.type),
    docs,
  };
});

route("GET", "/api/admin/docs/:id", async (c) => {
  needUser(c, "admin");
  const data = await getDoc(c.params.id);
  if (!data) throw new HttpError(404, "Document not found");
  return { data_url: data };
});

route("POST", "/api/admin/workers/:id/review", (c) => {
  needUser(c, "admin");
  const w = c.db.workers[c.params.id];
  if (!w) throw new HttpError(404, "Technician not found");
  if (c.body?.approve) {
    w.verification_status = "verified";
    w.verified_at = c.now;
    w.rejection_reason = undefined;
    w.docs.forEach((d) => (d.review_status = "approved"));
  } else {
    w.verification_status = "rejected";
    w.rejection_reason = str(c.body?.reason, 200) || "Documents could not be verified";
    w.is_available = false;
    w.docs.forEach((d) => (d.review_status = "rejected"));
  }
  c.dirty = true;
  return { ok: true, status: w.verification_status };
});

/* admins: any admin can add others (email + password sign-in) */

const isEmail = (e: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);

route("GET", "/api/admin/admins", (c) => {
  const me = needUser(c, "admin");
  const admins = Object.values(c.db.users)
    .filter((u) => u.role === "admin")
    .sort((a, b) => a.created_at - b.created_at)
    .map((u) => ({
      id: u.id,
      name: u.full_name,
      email: u.email ?? "",
      added_by: u.added_by ? c.db.users[u.added_by]?.full_name || "an admin" : undefined,
      you: u.id === me.id,
      can_remove: !!u.added_by && u.id !== me.id,
    }));
  return { admins };
});

route("POST", "/api/admin/admins", (c) => {
  const me = needUser(c, "admin");
  const email = str(c.body?.email, 120).toLowerCase();
  const name = str(c.body?.name, 60);
  const password = String(c.body?.password ?? "");
  if (name.length < 2) throw bad("Enter the new admin's name");
  if (!isEmail(email)) throw bad("Enter a valid email address");
  if (password.length < 10) throw bad("The password must be at least 10 characters");
  if (Object.values(c.db.users).some((u) => u.email === email)) throw new HttpError(409, "That email is already an admin");
  const user: User = { id: uid("u"), phone: "", email, full_name: name, role: "admin", is_phone_verified: false, created_at: c.now, added_by: me.id };
  setLoginCode(user, password);
  c.db.users[user.id] = user;
  c.dirty = true;
  return { ok: true, email, name };
});

route("POST", "/api/admin/admins/:id/remove", (c) => {
  const me = needUser(c, "admin");
  const target = c.db.users[c.params.id];
  if (!target || target.role !== "admin") throw new HttpError(404, "Admin not found");
  if (target.id === me.id) throw bad("You can't remove yourself");
  if (!target.added_by) throw bad("This admin is set up in the server settings and can't be removed here");
  delete c.db.users[target.id];
  c.dirty = true;
  return { ok: true };
});

route("POST", "/api/admin/settings", (c) => {
  needUser(c, "admin");
  const rate = Number(c.body?.commission_rate);
  if (!(rate >= 0 && rate <= 0.5)) throw bad("Commission must be between 0% and 50%");
  c.db.settings.commission_rate = rate;
  c.dirty = true;
  return { commission_rate: rate };
});

/* ------------------------------------------------------------ dispatch */

export async function handle(req: Req): Promise<Res> {
  try {
    const path = req.path.replace(/\/+$/, "") || "/";
    const candidates = routes.filter((r) => r.re.test(path));
    if (!candidates.length) return { status: 404, body: { error: "Not found" } };
    const match = candidates.find((r) => r.method === req.method);
    if (!match) return { status: 405, body: { error: "Method not allowed" } };

    // Optimistic concurrency: if another request saved first, reload and run the handler again.
    for (let attempt = 0; attempt < 8; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, Math.random() * 25 * attempt));
      const now = Date.now();
      const db = await loadDB();
      const needsSave = ensureSeed(db, now);
      const params: Record<string, string> = {};
      const m = match.re.exec(path)!;
      match.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));

      const auth = req.headers["authorization"] || req.headers["Authorization"];
      const token = auth?.startsWith("Bearer ") ? auth.slice(7) : undefined;
      const session = readToken(token, now);
      const ctx: Ctx = {
        db,
        now,
        user: session ? db.users[session.uid] : undefined,
        expired: !!token && !session,
        params,
        query: req.query,
        body: req.body,
        dirty: needsSave,
      };
      let body: unknown;
      let failure: HttpError | undefined;
      try {
        body = await match.h(ctx);
      } catch (e) {
        // A rejected request may still have changed state (e.g. counting a wrong login code), so persist it.
        if (e instanceof HttpError && ctx.dirty) failure = e;
        else throw e;
      }
      if (!ctx.dirty || (await saveDB(db))) {
        if (failure) throw failure;
        // Keep an active session alive: once half the idle window has passed, hand the app a fresh token. Only when the
        // app says the person is really using it (taps, or a live job), so an abandoned tab still times out.
        const headers: Record<string, string> = {};
        if (session && ctx.user && req.headers["x-activity"] === "1" && session.exp - now < IDLE_MS() / 2) {
          headers["x-session-token"] = signToken(session.uid, now);
        }
        return { status: 200, body, headers };
      }
    }
    return { status: 409, body: { error: "The server is busy. Please try again." } };
  } catch (e) {
    if (e instanceof HttpError) return { status: e.status, body: { error: e.message } };
    console.error(e);
    if (req.path.replace(/\/+$/, "") === "/api/health") {
      return { status: 500, body: { ok: false, store: storeMode(), error: String((e as Error).message).slice(0, 200) } };
    }
    return { status: 500, body: { error: "Something went wrong. Please try again." } };
  }
}
