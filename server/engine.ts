import type {
  Job,
  JobView,
  LatLng,
  OfferView,
  Payment,
  Worker,
} from "../shared/types";
import type { DB } from "./store";
import { haversineKm, round2, roadKm } from "./geo";
import { skillById } from "./skills";

export const cfg = () => ({
  /** Average road speed used to estimate arrival times. */
  driveKmh: Number(process.env.DRIVE_SPEED_KMH ?? 25),
  /** A request is shown to every eligible technician at once for this long; the first to accept gets the job. */
  searchWindowMs: 60_000,
  /** A negotiation nobody finishes (no agreement, or agreed but the technician never sets off) lapses after this long. */
  negotiationMs: Number(process.env.NEGOTIATION_MIN ?? 20) * 60_000,
  /** Only technicians this close (straight line) to the job are notified. */
  radiusKm: Number(process.env.MATCH_RADIUS_KM ?? 5),
  heartbeatMs: 90_000,
});

export const ACTIVE = ["negotiating", "accepted", "arrived", "in_progress"] as const;
const isActive = (s: Job["status"]) => (ACTIVE as readonly string[]).includes(s);
export const isOpen = (s: Job["status"]) => s === "searching" || isActive(s) || s === "completed";

/** Technicians who are on a job (negotiating, travelling, working or waiting to be paid). */
export function busyWorkerIds(db: DB): Set<string> {
  return new Set(
    Object.values(db.jobs)
      .filter((j) => j.worker_id && (isActive(j.status) || j.status === "completed"))
      .map((j) => j.worker_id as string),
  );
}

export function activeJobFor(db: DB, workerId: string): Job | undefined {
  return Object.values(db.jobs).find((j) => j.worker_id === workerId && (isActive(j.status) || j.status === "completed"));
}

export function workerPosition(db: DB, job: Job): LatLng | undefined {
  return job.worker_id ? db.workers[job.worker_id]?.location : undefined;
}

const searchStart = (job: Job) => job.search_started_at ?? job.created_at;
export const searchExpiresAt = (job: Job) => searchStart(job) + cfg().searchWindowMs;

/**
 * Every technician who should see this request right now: verified, online with a fresh location, free, has the
 * trade, has not declined, and is within the radius. There is no ranking: it is first to accept, first served.
 */
export function eligibleWorkers(db: DB, job: Job, now: number): Worker[] {
  const c = cfg();
  const busy = busyWorkerIds(db);
  return Object.values(db.workers).filter(
    (w) =>
      w.verification_status === "verified" &&
      w.is_available &&
      w.user_id !== job.customer_id &&
      w.skill_ids.includes(job.skill_id) &&
      !job.tried.includes(w.user_id) &&
      !busy.has(w.user_id) &&
      !!w.location &&
      !!w.location_at &&
      now - w.location_at <= c.heartbeatMs &&
      haversineKm(w.location, job.location) <= c.radiusKm,
  );
}

export const isEligible = (db: DB, job: Job, workerId: string, now: number) =>
  job.status === "searching" && now < searchExpiresAt(job) && eligibleWorkers(db, job, now).some((w) => w.user_id === workerId);

/** The first technician to accept gets the job, but nobody travels yet: they discuss the problem and agree a price first. */
export function acceptJob(db: DB, job: Job, workerId: string, start: LatLng | undefined, at: number) {
  job.status = "negotiating";
  job.worker_id = workerId;
  job.accepted_at = at;
  job.worker_start = start ?? db.workers[workerId]?.location ?? job.location;
}

/** Takes the job back from its technician and puts it out to the others, clearing everything agreed with that technician. */
export function releaseJob(db: DB, job: Job, now: number) {
  if (job.worker_id && !job.tried.includes(job.worker_id)) job.tried.push(job.worker_id);
  job.status = "searching";
  job.worker_id = undefined;
  job.accepted_at = undefined;
  job.worker_start = undefined;
  job.proposal = undefined;
  job.agreed_price = undefined;
  job.final_price = undefined;
  job.price_agreed_at = undefined;
  job.search_started_at = now;
  delete db.messages[job.id];
}

/** Lazily advances a job's state machine. Returns true when the job was modified. */
export function advanceJob(db: DB, job: Job, now: number): boolean {
  let dirty = false;

  if (job.status === "negotiating" && job.accepted_at && now - job.accepted_at > cfg().negotiationMs) {
    releaseJob(db, job, now);
    dirty = true;
  }

  if (job.status === "searching") {
    // Nobody left who could take it (none online nearby, or all declined), or the search window ran out.
    if (now >= searchExpiresAt(job) || eligibleWorkers(db, job, now).length === 0) {
      job.status = "unmatched";
      return true;
    }
    return dirty;
  }

  const w = job.worker_id ? db.workers[job.worker_id] : undefined;
  if (!w) return dirty;

  if (job.status === "accepted" && w.location && haversineKm(w.location, job.location) < 0.06) {
    job.status = "arrived";
    job.arrived_at = now;
    dirty = true;
  }
  return dirty;
}

export function advanceAll(db: DB, now: number): boolean {
  let dirty = false;
  for (const j of Object.values(db.jobs)) {
    if (j.status === "searching" || isActive(j.status)) dirty = advanceJob(db, j, now) || dirty;
  }
  return dirty;
}

const initials = (n: string) =>
  n
    .split(/\s+/)
    .map((p) => p[0])
    .slice(0, 2)
    .join("")
    .toUpperCase();

export function jobView(db: DB, job: Job, now: number, viewer: "customer" | "worker" | "admin"): JobView {
  const skill = skillById(job.skill_id)!;
  const view: JobView = {
    id: job.id,
    status: job.status,
    skill,
    description: job.description,
    address: job.address,
    location: job.location,
    quoted_price: job.quoted_price,
    final_price: job.final_price,
    commission_rate: job.commission_rate_applied,
    created_at: job.created_at,
    rating: job.rating,
    cancel_reason: job.cancel_reason,
    proposal: job.proposal ? { price: job.proposal.price, by: job.proposal.by } : undefined,
    agreed_price: job.agreed_price,
    notified: job.status === "searching" ? eligibleWorkers(db, job, now).length : undefined,
    chat_count: (db.messages[job.id] ?? []).filter((m) => m.from !== viewer).length,
  };
  const w = job.worker_id ? db.workers[job.worker_id] : undefined;
  const wu = job.worker_id ? db.users[job.worker_id] : undefined;
  if (w && wu) {
    const pos = workerPosition(db, job);
    const travelling = job.status === "accepted" || job.status === "negotiating";
    const d = pos && travelling ? roadKm(pos, job.location) : 0;
    view.worker = {
      id: w.user_id,
      name: wu.full_name,
      rating: w.average_rating,
      jobs: w.total_jobs_completed,
      location: pos,
      distance_km: round2(pos && travelling ? d : 0),
      eta_sec: pos && travelling ? Math.round((d / cfg().driveKmh) * 3600) : 0,
      initials: initials(wu.full_name),
      has_photo: w.docs.some((d) => d.type === "profilePhoto"),
    };
  }
  if (viewer !== "customer") {
    const cu = db.users[job.customer_id];
    if (cu) view.customer = { name: cu.full_name };
  }
  if (job.payment_id) view.payment = db.payments[job.payment_id];
  return view;
}

export function offerView(db: DB, job: Job, worker: Worker, now: number): OfferView | undefined {
  if (!isEligible(db, job, worker.user_id, now)) return undefined;
  const skill = skillById(job.skill_id)!;
  const from = worker.location ?? job.location;
  const km = roadKm(from, job.location);
  const cu = db.users[job.customer_id];
  return {
    job_id: job.id,
    skill,
    description: job.description,
    address: job.address,
    location: job.location,
    distance_km: round2(km),
    eta_sec: Math.round((km / cfg().driveKmh) * 3600),
    price: job.quoted_price,
    commission_rate: job.commission_rate_applied,
    net_earnings: round2(job.quoted_price * (1 - job.commission_rate_applied)),
    expires_at: searchExpiresAt(job),
    customer_first_name: (cu?.full_name || "Customer").split(" ")[0],
  };
}

/**
 * The customer pays QuickFix, not the technician. QuickFix keeps its commission and credits the rest to the
 * technician's wallet, where it stays until they withdraw it.
 */
export function payJob(db: DB, job: Job, now: number): Payment {
  const total = job.final_price ?? job.quoted_price;
  const commission = round2(total * job.commission_rate_applied);
  const payout = round2(total - commission);
  const worker = db.workers[job.worker_id as string];
  const id = `pay_${now.toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
  const payment: Payment = {
    id,
    job_id: job.id,
    worker_id: worker.user_id,
    total_amount: total,
    commission_amount: commission,
    worker_payout_amount: payout,
    payment_method: "platform",
    transaction_reference: `QF-${Math.floor(Math.random() * 9e8 + 1e8)}`,
    paid_at: now,
  };
  db.payments[id] = payment;
  worker.wallet_balance = round2(worker.wallet_balance + payout);
  db.walletTx.push({
    id: `tx_${id}`,
    worker_id: worker.user_id,
    type: "earning",
    amount: payout,
    balance_after: worker.wallet_balance,
    job_id: job.id,
    description: `Job payment K${total.toFixed(2)} less ${(job.commission_rate_applied * 100).toFixed(0)}% commission`,
    created_at: now,
  });
  job.status = "paid";
  job.payment_id = id;
  return payment;
}
