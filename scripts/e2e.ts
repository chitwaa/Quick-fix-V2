process.env.QF_STORE ??= "memory";
process.env.AUTO_VERIFY_SECONDS = "0";
process.env.DEMO_SPEED_KMH = "5000";
import { handle } from "../server/app";
import assert from "assert";

async function call(method: string, path: string, body?: any, token?: string, query: Record<string, string> = {}) {
  const r = await handle({ method, path, query, body, headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { ...(r.body as any), http: r.status };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LUSAKA = { lat: -15.4167, lng: 28.2833 };

async function login(phone: string, role: string, name = "") {
  const o = await call("POST", "/api/auth/request-otp", { phone });
  assert.equal(o.http, 200, JSON.stringify(o));
  const v = await call("POST", "/api/auth/verify-otp", { phone, code: o.dev_otp, role, name });
  assert.equal(v.http, 200, JSON.stringify(v));
  return v as { token: string; user: any };
}

export const done = (async () => {
  // OTP rules
  assert.equal((await call("POST", "/api/auth/request-otp", { phone: "123" })).http, 400);
  const o = await call("POST", "/api/auth/request-otp", { phone: "0955 000 111" });
  assert.equal((await call("POST", "/api/auth/verify-otp", { phone: "0955000111", code: "0000" })).http, 400);
  assert.equal(o.phone, "+260955000111");

  const cust = await login("0977111222", "customer", "Chitwa");
  const tech = await login("0966222333", "worker", "Real Tech");
  const admin = await login("0970000000", "customer");
  assert.equal(admin.user.role, "admin");

  // Worker cannot go online before verification
  assert.equal((await call("POST", "/api/worker/availability", { online: true, location: LUSAKA }, tech.token)).http, 404);
  const img = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
  const apply = await call("POST", "/api/worker/apply", {
    full_name: "Real Tech", national_id_number: "123456/10/1", skill_ids: ["plumber"], years_experience: 5,
    docs: { nrcFront: { dataUrl: img }, nrcBack: { dataUrl: img }, certificate: { dataUrl: img }, proofOfAddress: { dataUrl: img }, profilePhoto: { dataUrl: img } },
  }, tech.token);
  assert.equal(apply.http, 200, JSON.stringify(apply));
  assert.equal((await call("POST", "/api/worker/availability", { online: true, location: LUSAKA }, tech.token)).http, 403);

  // Admin approves
  const ov = await call("GET", "/api/admin/overview", undefined, admin.token);
  assert.equal(ov.stats.workers_pending, 1);
  const rv = await call("POST", `/api/admin/workers/${tech.user.id}/review`, { approve: true }, admin.token);
  assert.equal(rv.http, 200);
  assert.equal((await call("POST", "/api/worker/availability", { online: true, location: { lat: LUSAKA.lat + 0.01, lng: LUSAKA.lng } }, tech.token)).is_available, true);

  // Customer requests a plumber -> real worker gets the offer first
  const job = (await call("POST", "/api/jobs", { skill_id: "plumber", description: "Leaking tap", address: "Kabulonga", location: LUSAKA }, cust.token)).job;
  assert.equal(job.status, "searching");
  const st = await call("GET", "/api/worker/state", undefined, tech.token);
  assert.ok(st.offer, "real worker should be offered the job");
  assert.equal(st.offer.price, 150);
  assert.equal(st.offer.net_earnings, 127.5);

  // Worker accepts -> location picked, distance/ETA available
  const acc = await call("POST", `/api/worker/jobs/${job.id}/accept`, { location: { lat: LUSAKA.lat + 0.01, lng: LUSAKA.lng } }, tech.token);
  assert.equal(acc.job.status, "accepted");
  const track = (await call("GET", `/api/jobs/${job.id}`, undefined, cust.token)).job;
  assert.ok(track.worker.distance_km > 1 && track.worker.eta_sec > 0, "distance + ETA");
  // Worker drives to the customer
  await call("POST", "/api/worker/location", LUSAKA, tech.token);
  assert.equal((await call("GET", `/api/jobs/${job.id}`, undefined, cust.token)).job.status, "arrived");
  await call("POST", `/api/worker/jobs/${job.id}/start`, {}, tech.token);
  const done = await call("POST", `/api/worker/jobs/${job.id}/complete`, {}, tech.token);
  assert.equal(done.job.status, "completed");

  // Pay by mobile money: 15% commission, balance sits in the wallet
  const paid = (await call("POST", `/api/jobs/${job.id}/pay`, { method: "mobile_money", provider: "MTN MoMo" }, cust.token)).job;
  assert.equal(paid.status, "paid");
  assert.equal(paid.payment.commission_amount, 22.5);
  assert.equal(paid.payment.worker_payout_amount, 127.5);
  let wallet = await call("GET", "/api/worker/wallet", undefined, tech.token);
  assert.equal(wallet.balance, 127.5);
  await call("POST", `/api/jobs/${job.id}/rate`, { rating: 5 }, cust.token);

  // Second job paid in cash: commission is debited from the wallet
  await call("POST", "/api/worker/availability", { online: true, location: LUSAKA }, tech.token);
  const j2 = (await call("POST", "/api/jobs", { skill_id: "plumber", description: "Blocked drain", location: LUSAKA }, cust.token)).job;
  await call("POST", `/api/worker/jobs/${j2.id}/accept`, { location: LUSAKA }, tech.token);
  await call("POST", `/api/worker/jobs/${j2.id}/start`, {}, tech.token);
  await call("POST", `/api/worker/jobs/${j2.id}/complete`, {}, tech.token);
  await call("POST", `/api/jobs/${j2.id}/pay`, { method: "cash" }, cust.token);
  wallet = await call("GET", "/api/worker/wallet", undefined, tech.token);
  assert.equal(wallet.balance, 105);

  // Simulated technician fallback (electrician has no real worker)
  const j3 = (await call("POST", "/api/jobs", { skill_id: "electrician", description: "No power in kitchen", location: LUSAKA }, cust.token)).job;
  assert.equal(j3.status, "searching");
  await sleep(50);
  const shots: string[] = [];
  const t0 = Date.now();
  let cur = j3;
  while (Date.now() - t0 < 45000 && cur.status !== "completed") {
    cur = (await call("GET", `/api/jobs/${j3.id}`, undefined, cust.token)).job;
    if (shots[shots.length - 1] !== cur.status) shots.push(cur.status);
    await sleep(500);
  }
  assert.equal(cur.status, "completed", `stuck at ${shots.join(">")}`);
  console.log("bot flow:", shots.join(" > "));

  const ov2 = await call("GET", "/api/admin/overview", undefined, admin.token);
  assert.equal(ov2.stats.commission_earned, 45);
  assert.equal(ov2.stats.jobs_paid, 2);
  console.log("All checks passed. Commission earned:", ov2.stats.commission_earned);
})().catch((e) => {
  console.error("FAIL", e);
  process.exit(1);
});
