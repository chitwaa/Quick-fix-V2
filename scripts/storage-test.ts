/**
 * Tests the storage design itself (not the product flows, e2e.ts covers those):
 *  1. The hot document stays small and bounded however much chat, history and heartbeat traffic there is.
 *  2. Finished jobs are archived out of it but stay readable, rate-able and listed in history.
 *  3. A database in the old single-document format (v2) migrates to the new layout with nothing lost.
 */
process.env.QF_STORE = "memory";
process.env.ADMIN_EMAIL = "boss@example.com";
process.env.ADMIN_PASSWORD = "correct horse battery";
process.env.ARCHIVE_AFTER_MIN = "0.01"; // 0.6 s
import assert from "assert";
import { handle } from "../server/app";
import { hotSize, hotVersion, rowGet, rowScan } from "../server/store";

async function call(method: string, path: string, body?: any, token?: string, query: Record<string, string> = {}) {
  const r = await handle({ method, path, query, body, headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { ...(r.body as any), http: r.status };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hot = () => JSON.parse((globalThis as any).__qf_hot as string);
const LUSAKA = { lat: -15.4167, lng: 28.2833 };
const NEAR = { lat: LUSAKA.lat + 0.01, lng: LUSAKA.lng };
const img = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";

async function register(phone: string, role: string, name: string) {
  const r = await call("POST", "/api/auth/register", { phone, name, role, code: "123456" });
  assert.equal(r.http, 200, JSON.stringify(r));
  return r as { token: string; user: { id: string } };
}

async function main() {
  const admin = await call("POST", "/api/auth/admin-login", { email: "boss@example.com", password: "correct horse battery" });
  const cust = await register("0977000001", "customer", "Chitwa Customer");
  const tech = await register("0966000002", "worker", "Pat Plumber");
  const apply = await call(
    "POST",
    "/api/worker/apply",
    {
      full_name: "Pat Plumber", national_id_number: "123456/10/1", skill_ids: ["plumber"], years_experience: 4, bio: "x", city: "Lusaka",
      next_of_kin: { name: "Kin", relationship: "Sister", phone: "0955000999" },
      docs: { nrcFront: { dataUrl: img }, nrcBack: { dataUrl: img }, certificate: { dataUrl: img }, proofOfAddress: { dataUrl: img }, profilePhoto: { dataUrl: img } },
    },
    tech.token,
  );
  assert.equal(apply.http, 200, JSON.stringify(apply));
  await call("POST", `/api/admin/workers/${tech.user.id}/review`, { approve: true }, admin.token);
  assert.equal((await call("POST", "/api/worker/availability", { online: true, location: NEAR }, tech.token)).is_available, true);
  await call("POST", "/api/customer/deposit", { amount: 5000, provider: "MTN MoMo", phone: "0977000001" }, cust.token);

  // ---- 1. heartbeats never touch the hot document ----
  const v0 = hotVersion();
  const s0 = hotSize();
  for (let i = 0; i < 40; i++) {
    const r = await call("POST", "/api/worker/location", { lat: NEAR.lat + i * 1e-5, lng: NEAR.lng }, tech.token);
    assert.equal(r.http, 200);
  }
  assert.equal(hotVersion(), v0, "40 heartbeats didn't write the hot document at all");
  assert.equal(hotSize(), s0);
  assert.equal((await call("GET", "/api/nearby", undefined, cust.token, { skill_id: "plumber" })).count, 1, "yet the latest position is what customers see");
  assert.equal((await call("POST", "/api/worker/location", { lat: "x", lng: 1 }, tech.token)).http, 400, "heartbeats are still validated");
  assert.equal((await call("POST", "/api/worker/location", { lat: 1, lng: 1 }, cust.token)).http, 403, "and still only for technicians");
  assert.equal((await call("POST", "/api/worker/location", { lat: 1, lng: 1 })).http, 401, "and for signed-in people");

  // ---- 2. chat doesn't grow the hot document ----
  const job = (await call("POST", "/api/jobs", { skill_id: "plumber", description: "Leaking tap", location: LUSAKA }, cust.token)).job;
  assert.equal((await call("POST", `/api/worker/jobs/${job.id}/accept`, { location: NEAR }, tech.token)).job.status, "negotiating");
  const sAfterAccept = hotSize();
  for (let i = 0; i < 120; i++) {
    const who = i % 2 ? tech.token : cust.token;
    assert.equal((await call("POST", `/api/jobs/${job.id}/messages`, { text: `message number ${i} with some words in it to give it a realistic length` }, who)).http, 200);
  }
  assert.ok(hotSize() - sAfterAccept < 200, `120 chat messages added ${hotSize() - sAfterAccept} bytes to the hot document (only two counters)`);
  assert.equal(hot().messages, undefined, "there is no message store in the hot document");
  const all = (await call("GET", `/api/jobs/${job.id}/messages`, undefined, cust.token)).messages;
  assert.equal(all.length, 120);
  assert.deepEqual(all.map((m: any) => m.text.match(/\d+/)![0]), Array.from({ length: 120 }, (_, i) => String(i)), "in order");
  const since = (await call("GET", `/api/jobs/${job.id}/messages`, undefined, tech.token, { after: String(all[99].at) })).messages;
  assert.equal(since.length, 20, "'messages since' returns only the newer ones");
  assert.equal((await call("GET", `/api/jobs/${job.id}`, undefined, cust.token)).job.chat_count, 60, "the unread count comes from the counters on the job");
  assert.equal((await call("GET", `/api/jobs/${job.id}`, undefined, tech.token)).job.chat_count, 60);

  // ---- 3. run a job to the end, then watch it leave the hot document ----
  assert.equal((await call("POST", `/api/jobs/${job.id}/price/propose`, { price: 150 }, cust.token)).job.proposal.by, "customer");
  assert.equal((await call("POST", `/api/jobs/${job.id}/price/accept`, {}, tech.token)).job.agreed_price, 150);
  await call("POST", `/api/worker/jobs/${job.id}/depart`, { location: NEAR }, tech.token);
  await call("POST", "/api/worker/location", LUSAKA, tech.token);
  await call("GET", `/api/jobs/${job.id}`, undefined, cust.token); // arrival is noticed
  await call("POST", `/api/worker/jobs/${job.id}/start`, {}, tech.token);
  await call("POST", `/api/worker/jobs/${job.id}/complete`, {}, tech.token);
  const paid = (await call("POST", `/api/jobs/${job.id}/pay`, {}, cust.token)).job;
  assert.equal(paid.payment.total_amount, 150);
  assert.ok(hot().jobs[job.id], "a just-finished job is still in the hot document (people are looking at the receipt)");
  assert.equal(hot().payments, undefined, "payments are not kept in the hot document");
  assert.equal(hot().walletTx, undefined, "nor is any ledger");

  await sleep(900);
  await call("GET", "/api/me", undefined, cust.token); // any request does the housekeeping
  assert.equal(hot().jobs[job.id], undefined, "after a while the finished job leaves the hot document");
  assert.ok(await rowGet(`job:${job.id}`), "and lives in its own row");
  const archived = (await call("GET", `/api/jobs/${job.id}`, undefined, cust.token)).job;
  assert.equal(archived.status, "paid", "but is still readable by the customer");
  assert.equal(archived.payment.total_amount, 150, "with its payment");
  assert.equal((await call("GET", `/api/jobs/${job.id}`, undefined, tech.token)).job.status, "paid", "and by the technician");
  assert.equal((await call("GET", `/api/jobs/${job.id}`, undefined, (await register("0977000003", "customer", "Someone Else")).token)).http, 404, "but not by anyone else");
  assert.equal((await call("GET", `/api/jobs/${job.id}/messages`, undefined, cust.token)).messages.length, 120, "the whole conversation is still there");
  assert.equal((await call("POST", `/api/jobs/${job.id}/rate`, { rating: 4, review: "Good" }, cust.token)).job.rating, 4, "it can still be rated after being archived");
  assert.equal((await call("GET", `/api/jobs/${job.id}`, undefined, cust.token)).job.rating, 4, "and the rating sticks");
  assert.equal(((await call("GET", "/api/jobs", undefined, cust.token)).jobs as any[]).map((j) => j.id).includes(job.id), true, "history lists it");
  assert.equal(((await call("GET", "/api/worker/history", undefined, tech.token)).jobs as any[]).length, 1);
  assert.equal(((await rowScan(`uj:${cust.user.id}:`)).length), 1, "with an index entry per person");

  // ---- 4. the running totals, ledger and admin figures agree with each other ----
  const wallet = await call("GET", "/api/worker/wallet", undefined, tech.token);
  assert.equal(wallet.balance, 127.5);
  assert.equal(wallet.total_earned, 127.5);
  assert.equal(wallet.total_commission, 22.5);
  assert.equal(wallet.jobs_paid, 1);
  assert.equal(wallet.transactions.length, 1);
  assert.equal(wallet.transactions[0].type, "earning");
  const prof = await call("GET", "/api/customer/profile", undefined, cust.token);
  assert.equal(prof.trips, 1);
  assert.equal(prof.spent, 150);
  assert.deepEqual(prof.transactions.map((t: any) => t.type), ["payment", "deposit"]);
  const ov = await call("GET", "/api/admin/overview", undefined, admin.token);
  assert.equal(ov.stats.gmv, 150);
  assert.equal(ov.stats.commission_earned, 22.5);
  assert.equal(ov.stats.worker_payouts, 127.5);
  assert.equal(ov.stats.jobs_paid, 1);
  assert.equal(ov.recent_payments[0].worker, "Pat Plumber");
  assert.equal(ov.recent_payments[0].skill, "Plumber");
  assert.equal(ov.stats.workers_online, 1);

  // Many jobs later the hot document holds accounts, not history: once the dashboard's fixed "last 20 payments" list is
  // full, every further job adds essentially nothing to it.
  let sMid = 0;
  const TOTAL = 26;
  for (let n = 1; n < TOTAL; n++) {
    const j = (await call("POST", "/api/jobs", { skill_id: "plumber", description: `Job ${n}`, location: LUSAKA }, cust.token)).job;
    await call("POST", `/api/worker/jobs/${j.id}/accept`, { location: NEAR }, tech.token);
    await call("POST", `/api/jobs/${j.id}/price/propose`, { price: 150 }, cust.token);
    await call("POST", `/api/jobs/${j.id}/price/accept`, {}, tech.token);
    await call("POST", `/api/worker/jobs/${j.id}/depart`, { location: LUSAKA }, tech.token);
    await call("POST", "/api/worker/location", LUSAKA, tech.token);
    await call("GET", `/api/jobs/${j.id}`, undefined, cust.token);
    await call("POST", `/api/worker/jobs/${j.id}/start`, {}, tech.token);
    await call("POST", `/api/worker/jobs/${j.id}/complete`, {}, tech.token);
    assert.equal((await call("POST", `/api/jobs/${j.id}/pay`, {}, cust.token)).job.status, "paid");
    if (n === 21) {
      await sleep(900);
      await call("GET", "/api/me", undefined, cust.token);
      sMid = hotSize();
    }
  }
  await sleep(900);
  await call("GET", "/api/me", undefined, cust.token);
  assert.equal(Object.keys(hot().jobs).length, 0, `all ${TOTAL} finished jobs have left the hot document`);
  assert.ok(hotSize() - sMid < 300, `5 more jobs after the cap grew the hot document by ${hotSize() - sMid} bytes`);
  const wallet2 = await call("GET", "/api/worker/wallet", undefined, tech.token);
  assert.equal(wallet2.jobs_paid, TOTAL);
  assert.equal(wallet2.transactions.length, TOTAL, "the ledger has every payment");
  assert.equal(wallet2.balance, TOTAL * 127.5);
  assert.equal(((await call("GET", "/api/jobs", undefined, cust.token)).jobs as any[]).length, TOTAL, "and history lists all of them");
  assert.equal((await call("GET", "/api/admin/overview", undefined, admin.token)).recent_payments.length, 15, "the dashboard shows the latest 15");
  assert.equal(hot().stats.recent.length, 20, "from a fixed list of the last 20");

  console.log(`Storage design OK. Hot document: ${hotSize()} bytes after ${TOTAL} jobs, 120 chat messages and 40 heartbeats.`);
  await migration();
}

/** A database written by the previous version (everything in one document) is carried over with nothing lost. */
async function migration() {
  const T0 = Date.now() - 3 * 24 * 3600 * 1000; // a few days ago
  const old = {
    version: 2,
    settings: { commission_rate: 0.15 },
    platform: { withdrawn: 10, tx: [] },
    users: {
      u_c: { id: "u_c", phone: "+260977111000", full_name: "Old Customer", role: "customer", is_phone_verified: true, created_at: T0, wallet_balance: 300 },
      u_w: { id: "u_w", phone: "+260966222000", full_name: "Old Welder", role: "worker", is_phone_verified: true, created_at: T0 },
    },
    workers: {
      u_w: {
        user_id: "u_w", bio: "b", years_experience: 5, national_id_number: "1/1/1", skill_ids: ["welder"], base_district: "Lusaka",
        verification_status: "verified", is_available: true, location: { lat: -15.41, lng: 28.28 }, location_at: Date.now(),
        wallet_balance: 177, average_rating: 5, total_ratings: 1, total_jobs_completed: 2, docs: [],
      },
    },
    jobs: {
      job_paid: { id: "job_paid", customer_id: "u_c", worker_id: "u_w", skill_id: "welder", description: "Gate", address: "A", location: { lat: -15.4167, lng: 28.2833 }, status: "paid", quoted_price: 220, final_price: 220, commission_rate_applied: 0.15, tried: [], created_at: T0, payment_id: "pay_1", rating: 5 },
      job_paid2: { id: "job_paid2", customer_id: "u_c", worker_id: "u_w", skill_id: "welder", description: "Bars", address: "B", location: { lat: -15.4167, lng: 28.2833 }, status: "paid", quoted_price: 220, final_price: 220, commission_rate_applied: 0.15, tried: [], created_at: T0 + 1000, payment_id: "pay_2" },
      job_cancelled: { id: "job_cancelled", customer_id: "u_c", skill_id: "welder", description: "Nope", address: "C", location: { lat: -15.4167, lng: 28.2833 }, status: "cancelled", quoted_price: 220, commission_rate_applied: 0.15, tried: [], created_at: T0 + 2000, cancelled_at: T0 + 3000 },
      job_open: { id: "job_open", customer_id: "u_c", worker_id: "u_w", skill_id: "welder", description: "Still going", address: "D", location: { lat: -15.4167, lng: 28.2833 }, status: "negotiating", quoted_price: 220, commission_rate_applied: 0.15, tried: [], created_at: Date.now() - 60000, accepted_at: Date.now() - 30000 },
    },
    payments: {
      pay_1: { id: "pay_1", job_id: "job_paid", worker_id: "u_w", total_amount: 220, commission_amount: 33, worker_payout_amount: 187, payment_method: "platform", transaction_reference: "QF-1", paid_at: T0 + 500 },
      pay_2: { id: "pay_2", job_id: "job_paid2", worker_id: "u_w", total_amount: 220, commission_amount: 33, worker_payout_amount: 187, payment_method: "platform", transaction_reference: "QF-2", paid_at: T0 + 1500 },
    },
    walletTx: [
      { id: "tx_pay_1", worker_id: "u_w", type: "earning", amount: 187, balance_after: 187, job_id: "job_paid", description: "Job payment", created_at: T0 + 500 },
      { id: "tx_pay_2", worker_id: "u_w", type: "earning", amount: 187, balance_after: 374, job_id: "job_paid2", description: "Job payment", created_at: T0 + 1500 },
      { id: "tx_w1", worker_id: "u_w", type: "withdrawal", amount: -197, balance_after: 177, job_id: "", description: "Withdrawal", created_at: T0 + 5000 },
    ],
    customerTx: [
      { id: "ctx_1", user_id: "u_c", type: "deposit", amount: 1000, balance_after: 1000, description: "Deposit", created_at: T0 - 5000 },
      { id: "ctx_2", user_id: "u_c", type: "payment", amount: -220, balance_after: 780, job_id: "job_paid", description: "Paid", created_at: T0 + 400 },
      { id: "ctx_3", user_id: "u_c", type: "payment", amount: -220, balance_after: 560, job_id: "job_paid2", description: "Paid", created_at: T0 + 1400 },
    ],
    messages: {
      job_open: [
        { id: "m1", from: "customer", text: "hello", at: Date.now() - 50000 },
        { id: "m2", from: "worker", text: "hi there", at: Date.now() - 40000 },
        { id: "m3", from: "worker", text: "what's the problem?", at: Date.now() - 30000 },
      ],
      job_paid: [{ id: "m0", from: "customer", text: "old chat", at: T0 + 100 }],
    },
  };
  // Put it in the store exactly as the old version would have left it.
  (globalThis as any).__qf_hot = JSON.stringify(old);
  (globalThis as any).__qf_ver = 99;
  (globalThis as any).__qf_rows = new Map();

  const login = async (phone: string) => (await call("POST", "/api/auth/login", { phone, code: "123456" })) as any;
  const cust = await login("0977111000");
  assert.equal(cust.http, 200, "an existing account signs straight in after the upgrade");
  const tech = await login("0966222000");
  assert.equal(tech.http, 200);

  const h = hot();
  assert.equal(h.version, 3, "the data model is now version 3");
  for (const legacy of ["payments", "walletTx", "customerTx", "messages"]) assert.equal(h[legacy], undefined, `${legacy} left the hot document`);
  assert.deepEqual(Object.keys(h.jobs), ["job_open"], "only the open job stays hot");
  assert.equal(h.workers.u_w.location, undefined, "positions moved out");
  assert.equal(h.workers.u_w.total_earned, 374);
  assert.equal(h.workers.u_w.total_commission, 66);
  assert.equal(h.workers.u_w.jobs_paid, 2);
  assert.equal(h.workers.u_w.total_withdrawn, 197);
  assert.equal(h.stats.gmv, 440);
  assert.equal(h.stats.commission, 66);
  assert.equal(h.users.u_c.trips, 2);
  assert.equal(h.users.u_c.spent, 440);
  assert.deepEqual(h.jobs.job_open.msgs, { customer: 1, worker: 2, last_at: h.jobs.job_open.msgs.last_at });

  const prof = await call("GET", "/api/customer/profile", undefined, cust.token);
  assert.equal(prof.balance, 300, "balances are untouched");
  assert.deepEqual(prof.transactions.map((t: any) => t.id), ["ctx_3", "ctx_2", "ctx_1"], "customer history is carried over, newest first");
  assert.equal(prof.trips, 2);
  assert.equal(prof.spent, 440);
  const wallet = await call("GET", "/api/worker/wallet", undefined, tech.token);
  assert.equal(wallet.balance, 177);
  assert.deepEqual(wallet.transactions.map((t: any) => t.id), ["tx_w1", "tx_pay_2", "tx_pay_1"], "technician history is carried over");
  assert.equal(wallet.total_earned, 374);
  assert.equal(wallet.total_withdrawn, 197);
  assert.equal(wallet.transactions[0].type, "withdrawal");

  const finished = ((await call("GET", "/api/jobs", undefined, cust.token)).jobs as any[]).map((j) => j.id);
  assert.deepEqual(finished.sort(), ["job_cancelled", "job_paid", "job_paid2"], "finished jobs are in the archive and in history");
  const oldJob = (await call("GET", "/api/jobs/job_paid", undefined, cust.token)).job;
  assert.equal(oldJob.payment.total_amount, 220, "with their payments");
  assert.equal(oldJob.rating, 5);
  assert.equal((await call("GET", "/api/jobs/job_paid/messages", undefined, cust.token)).messages[0].text, "old chat");
  const open = (await call("GET", "/api/jobs/job_open", undefined, cust.token)).job;
  assert.equal(open.status, "negotiating");
  assert.equal(open.chat_count, 2, "the unread count survived");
  assert.deepEqual((await call("GET", "/api/jobs/job_open/messages", undefined, cust.token)).messages.map((m: any) => m.text), ["hello", "hi there", "what's the problem?"]);
  assert.equal(((await call("GET", "/api/worker/state", undefined, tech.token)).active_job).id, "job_open");

  const admin = await call("POST", "/api/auth/admin-login", { email: "boss@example.com", password: "correct horse battery" });
  const ov = await call("GET", "/api/admin/overview", undefined, admin.token);
  assert.equal(ov.stats.gmv, 440);
  assert.equal(ov.stats.commission_earned, 66);
  assert.equal(ov.stats.jobs_paid, 2);
  assert.equal(ov.stats.withdrawn, 197);
  assert.equal(ov.earnings.available, 56, "K66 commission less the K10 already withdrawn");
  assert.equal(ov.recent_payments.length, 2);
  assert.equal(ov.recent_payments[0].worker, "Old Welder");

  console.log("Migration OK: an old single-document database moved to the new layout with every balance, payment, chat and job intact.");
}

main().catch((e) => {
  console.error("FAIL", e);
  process.exit(1);
});
