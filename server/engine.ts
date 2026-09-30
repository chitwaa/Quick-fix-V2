import type {
  Job,
  JobView,
  LatLng,
  OfferView,
  Payment,
  PaymentMethod,
  Worker,
} from "../shared/types";
import type { DB } from "./store";
import { hash01, haversineKm, lerp, offsetPoint, round2, roadKm } from "./geo";
import { skillById } from "./skills";

export const cfg = () => {
  const demo = process.env.DEMO_MODE !== "false";
  return {
    demo,
    speedKmh: Number(process.env.DEMO_SPEED_KMH ?? (demo ? 150 : 25)),
    // Real technicians drive at a believable pace so spoken directions have time to be heard.
    driveKmh: Number(process.env.DRIVE_SPEED_KMH ?? (demo ? 50 : 25)),
    offerTtlMs: 20_000,
    radiusKm: 25,
    heartbeatMs: 90_000,
    autoVerifySec: Number(process.env.AUTO_VERIFY_SECONDS ?? (demo ? 20 : 0)),
  };
};

export const ACTIVE = ["accepted", "arrived", "in_progress"] as const;
const isActive = (s: Job["status"]) => (ACTIVE as readonly string[]).includes(s);
export const isOpen = (s: Job["status"]) => s === "searching" || isActive(s) || s === "completed";

export function activeJobFor(db: DB, workerId: string): Job | undefined {
  return Object.values(db.jobs).find((j) => j.worker_id === workerId && (isActive(j.status) || j.status === "completed"));
}

function botStart(job: Job, workerId: string): LatLng {
  return offsetPoint(job.location, 1.2 + hash01(job.id + workerId) * 1.3, hash01(workerId + job.id) * 360);
}

function travelMs(job: Job): number {
  const from = job.worker_start ?? job.location;
  return Math.max(8000, (roadKm(from, job.location) / cfg().speedKmh) * 3_600_000);
}

export function workerPosition(db: DB, job: Job, now: number): LatLng | undefined {
  if (!job.worker_id) return undefined;
  const w = db.workers[job.worker_id];
  if (!w) return undefined;
  if (w.is_bot) {
    if (!job.worker_start || !job.accepted_at) return undefined;
    if (job.status !== "accepted") return job.location;
    const t = Math.min(1, (now - job.accepted_at) / travelMs(job));
    return lerp(job.worker_start, job.location, t);
  }
  return w.location;
}

function pickNext(db: DB, job: Job, now: number): Worker | undefined {
  const c = cfg();
  const busy = new Set(
    Object.values(db.jobs)
      .filter((j) => j.worker_id && (isActive(j.status) || j.status === "completed"))
      .map((j) => j.worker_id as string),
  );
  const real = Object.values(db.workers)
    .filter(
      (w) =>
        !w.is_bot &&
        w.verification_status === "verified" &&
        w.is_available &&
        w.user_id !== job.customer_id &&
        w.skill_ids.includes(job.skill_id) &&
        !job.tried.includes(w.user_id) &&
        !busy.has(w.user_id) &&
        w.location &&
        w.location_at &&
        now - w.location_at <= c.heartbeatMs &&
        haversineKm(w.location, job.location) <= c.radiusKm,
    )
    .sort(
      (a, b) =>
        haversineKm(a.location as LatLng, job.location) - haversineKm(b.location as LatLng, job.location) ||
        b.average_rating - a.average_rating,
    );
  if (real.length) return real[0];
  if (!c.demo) return undefined;
  return Object.values(db.workers)
    .filter((w) => w.is_bot && w.skill_ids.includes(job.skill_id) && !job.tried.includes(w.user_id))
    .sort((a, b) => hash01(job.id + b.user_id) - hash01(job.id + a.user_id))[0];
}

export function acceptJob(db: DB, job: Job, workerId: string, start: LatLng | undefined, at: number) {
  job.status = "accepted";
  job.worker_id = workerId;
  job.accepted_at = at;
  job.worker_start = start ?? db.workers[workerId]?.location ?? job.location;
  job.offer = undefined;
}

function completeJob(db: DB, job: Job, at: number) {
  job.status = "completed";
  job.completed_at = at;
  job.final_price = job.final_price ?? job.quoted_price;
  const w = job.worker_id ? db.workers[job.worker_id] : undefined;
  if (w) w.total_jobs_completed += 1;
}

/** Lazily advances a job's state machine. Returns true when the job was modified. */
export function advanceJob(db: DB, job: Job, now: number): boolean {
  let dirty = false;
  const c = cfg();

  if (job.status === "searching") {
    for (let i = 0; i < 8 && job.status === "searching"; i++) {
      if (job.offer) {
        const w = db.workers[job.offer.worker_id];
        if (w?.is_bot) {
          const delay = 3000 + hash01(job.id + w.user_id) * 4000;
          if (now >= job.offer.offered_at + delay) {
            acceptJob(db, job, w.user_id, botStart(job, w.user_id), job.offer.offered_at + delay);
            dirty = true;
            break;
          }
          return dirty;
        }
        if (now >= job.offer.expires_at) {
          job.tried.push(job.offer.worker_id);
          job.offer = undefined;
          dirty = true;
        } else return dirty;
      }
      const next = pickNext(db, job, now);
      if (!next) {
        job.status = "unmatched";
        return true;
      }
      job.offer = {
        worker_id: next.user_id,
        offered_at: now,
        expires_at: now + (next.is_bot ? 600_000 : c.offerTtlMs),
      };
      dirty = true;
    }
  }

  const w = job.worker_id ? db.workers[job.worker_id] : undefined;
  if (!w) return dirty;

  if (w.is_bot) {
    if (job.status === "accepted" && job.accepted_at) {
      const arrivedAt = job.accepted_at + travelMs(job);
      if (now >= arrivedAt) {
        job.status = "arrived";
        job.arrived_at = arrivedAt;
        dirty = true;
      }
    }
    if (job.status === "arrived" && job.arrived_at && now >= job.arrived_at + 4000) {
      job.status = "in_progress";
      job.started_at = job.arrived_at + 4000;
      dirty = true;
    }
    if (job.status === "in_progress" && job.started_at && now >= job.started_at + 12_000) {
      completeJob(db, job, job.started_at + 12_000);
      dirty = true;
    }
  } else if (job.status === "accepted" && w.location && haversineKm(w.location, job.location) < 0.06) {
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
    search_round: job.tried.length + 1,
  };
  const w = job.worker_id ? db.workers[job.worker_id] : undefined;
  const wu = job.worker_id ? db.users[job.worker_id] : undefined;
  if (w && wu) {
    const pos = workerPosition(db, job, now);
    const d = pos && job.status === "accepted" ? roadKm(pos, job.location) : 0;
    view.worker = {
      id: w.user_id,
      name: wu.full_name,
      phone: wu.phone,
      rating: w.average_rating,
      jobs: w.total_jobs_completed,
      location: pos,
      distance_km: round2(pos ? (job.status === "accepted" ? d : 0) : 0),
      eta_sec: pos && job.status === "accepted" ? Math.round((d / (w.is_bot ? cfg().speedKmh : cfg().driveKmh)) * 3600) : 0,
      initials: initials(wu.full_name),
    };
  }
  if (viewer !== "customer") {
    const cu = db.users[job.customer_id];
    if (cu) view.customer = { name: cu.full_name, phone: cu.phone };
  }
  if (job.payment_id) view.payment = db.payments[job.payment_id];
  return view;
}

export function offerView(db: DB, job: Job, worker: Worker): OfferView | undefined {
  if (!job.offer || job.offer.worker_id !== worker.user_id) return undefined;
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
    expires_at: job.offer.expires_at,
    customer_first_name: (cu?.full_name || "Customer").split(" ")[0],
  };
}

export function payJob(db: DB, job: Job, method: PaymentMethod, provider: string | undefined, now: number): Payment {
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
    payment_method: method,
    provider,
    transaction_reference: `QF-${Math.floor(Math.random() * 9e8 + 1e8)}`,
    paid_at: now,
  };
  db.payments[id] = payment;
  if (method === "mobile_money") {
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
  } else {
    worker.wallet_balance = round2(worker.wallet_balance - commission);
    db.walletTx.push({
      id: `tx_${id}`,
      worker_id: worker.user_id,
      type: "commission_debit",
      amount: -commission,
      balance_after: worker.wallet_balance,
      job_id: job.id,
      description: `Cash job K${total.toFixed(2)} - ${(job.commission_rate_applied * 100).toFixed(0)}% commission owed`,
      created_at: now,
    });
  }
  job.status = "paid";
  job.payment_id = id;
  return payment;
}
