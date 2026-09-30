process.env.QF_STORE ??= "memory";
process.env.ADMIN_EMAIL = "Boss@Example.com";
process.env.ADMIN_PASSWORD = "correct horse battery";
process.env.SEED_WORKER_PHONE = "0977123456";
process.env.SEED_WORKER_NAME = "Patrick Nkhoma";
import { handle } from "../server/app";
import assert from "assert";

async function call(method: string, path: string, body?: any, token?: string, query: Record<string, string> = {}) {
  const r = await handle({ method, path, query, body, headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { ...(r.body as any), http: r.status };
}
const LUSAKA = { lat: -15.4167, lng: 28.2833 };
const NEAR = { lat: LUSAKA.lat + 0.01, lng: LUSAKA.lng };

const OTP = "123456";
async function register(phone: string, role: string, name: string) {
  const r = await call("POST", "/api/auth/register", { phone, name, role, code: OTP });
  assert.equal(r.http, 200, JSON.stringify(r));
  return r as { token: string; user: any };
}
async function signIn(phone: string, code = OTP) {
  const r = await call("POST", "/api/auth/login", { phone, code });
  assert.equal(r.http, 200, JSON.stringify(r));
  return r as { token: string; user: any };
}

export const done = (async () => {
  // ---- accounts: tied to the phone number, verified with the demo code (123456)
  assert.equal((await call("POST", "/api/auth/lookup", { phone: "123" })).http, 400);
  assert.equal((await call("POST", "/api/auth/lookup", { phone: "0955 000 111" })).exists, false);
  assert.equal((await call("POST", "/api/auth/register", { phone: "0955000111", name: "X", code: "000000" })).http, 400, "wrong code cannot create an account");
  assert.equal((await call("POST", "/api/auth/lookup", { phone: "0955000111" })).exists, false);

  const cust = await register("0977111222", "customer", "Chitwa Lwando");
  assert.equal((await call("POST", "/api/auth/lookup", { phone: "0977 111 222" })).exists, true);
  assert.equal((await call("POST", "/api/auth/register", { phone: "0977111222", name: "Thief", code: OTP })).http, 409, "a number belongs to one account");
  assert.equal((await signIn("0977111222")).user.id, cust.user.id, "the same number signs back into the same account");
  assert.equal((await signIn("+260 977 111 222")).user.id, cust.user.id, "any phone format");
  assert.equal((await call("POST", "/api/auth/login", { phone: "0977111222", code: "111111" })).http, 400);
  assert.equal((await call("POST", "/api/auth/login", { phone: "0999999999", code: OTP })).http, 400, "unknown number has no account");

  const stranger = await register("0966555444", "customer", "Second Customer");

  // admins use email + password only: never a phone code, and a phone number can't register as one
  const admin = await call("POST", "/api/auth/admin-login", { email: "boss@example.com", password: "correct horse battery" });
  assert.equal(admin.http, 200, JSON.stringify(admin));
  assert.equal(admin.user.role, "admin");
  assert.equal((await call("POST", "/api/auth/admin-login", { email: "boss@example.com", password: "wrong" })).http, 400);
  assert.equal((await call("POST", "/api/auth/admin-login", { email: "nobody@example.com", password: "correct horse battery" })).http, 400);
  assert.equal((await call("POST", "/api/auth/register", { phone: "0970000000", name: "Boss", role: "admin", code: OTP })).user.role, "customer", "cannot self-register as admin");
  assert.equal((await call("GET", "/api/admin/overview", undefined, cust.token)).http, 403);

  // ---- the real, pre-verified welder from the environment
  const welder = await signIn("0977123456");
  assert.equal(welder.user.role, "worker");
  assert.equal(welder.user.full_name, "Patrick Nkhoma");
  const ws = await call("GET", "/api/worker/state", undefined, welder.token);
  assert.equal(ws.worker.verification_status, "verified");

  // no simulated technicians exist
  const c2 = await signIn("0966555444");
  assert.equal((await call("GET", "/api/nearby", undefined, c2.token, { skill_id: "plumber" })).count, 0);
  assert.equal((await call("GET", "/api/nearby", undefined, c2.token, { skill_id: "welder" })).count, 0, "welder not online yet");

  // ---- request with nobody online -> unmatched (no fake worker turns up)
  const custTok = stranger.token;
  const none = (await call("POST", "/api/jobs", { skill_id: "welder", description: "Fix my gate", location: LUSAKA }, custTok)).job;
  assert.equal(none.status, "unmatched");
  await call("POST", `/api/jobs/${none.id}/cancel`, {}, custTok);

  // ---- welder goes online with a real location and gets the offer
  assert.equal((await call("POST", "/api/worker/availability", { online: true, location: NEAR }, welder.token)).is_available, true);
  assert.equal((await call("GET", "/api/nearby", undefined, custTok, { skill_id: "welder" })).count, 1);
  const job = (await call("POST", "/api/jobs", { skill_id: "welder", description: "Gate hinge broken", address: "Kabulonga", location: LUSAKA }, custTok)).job;
  assert.equal(job.status, "searching");
  const st = await call("GET", "/api/worker/state", undefined, welder.token);
  assert.ok(st.offer, "the real welder is offered the job");
  assert.equal(st.offer.price, 220);

  // chat is closed until the job is accepted
  assert.equal((await call("POST", `/api/jobs/${job.id}/messages`, { text: "hello?" }, custTok)).http, 400);

  const acc = await call("POST", `/api/worker/jobs/${job.id}/accept`, { location: NEAR }, welder.token);
  assert.equal(acc.job.status, "accepted");
  const track = (await call("GET", `/api/jobs/${job.id}`, undefined, custTok)).job;
  assert.equal(track.worker.name, "Patrick Nkhoma");
  assert.equal(track.worker.phone, "+260977123456");
  assert.ok(track.worker.distance_km > 1 && track.worker.eta_sec > 0, "distance + ETA from the real GPS position");

  // ---- in-app chat between the two real people
  const m1 = await call("POST", `/api/jobs/${job.id}/messages`, { text: "Hi Patrick, the gate is the blue one" }, custTok);
  assert.equal(m1.http, 200);
  await call("POST", `/api/jobs/${job.id}/messages`, { text: "On my way, 10 minutes" }, welder.token);
  const seenByWelder = (await call("GET", `/api/jobs/${job.id}/messages`, undefined, welder.token)).messages;
  assert.deepEqual(seenByWelder.map((m: any) => [m.mine, m.text]), [[false, "Hi Patrick, the gate is the blue one"], [true, "On my way, 10 minutes"]]);
  assert.equal((await call("GET", `/api/jobs/${job.id}`, undefined, custTok)).job.chat_count, 1, "customer has 1 message from the welder");
  assert.equal((await call("GET", `/api/jobs/${job.id}`, undefined, welder.token)).job.chat_count, 1);
  const later = (await call("GET", `/api/jobs/${job.id}/messages`, undefined, custTok, { after: String(m1.message.at) })).messages;
  assert.equal(later.length, 1);
  assert.equal((await call("GET", `/api/jobs/${job.id}/messages`, undefined, cust.token)).http, 404, "outsiders cannot read the chat");

  // ---- arrival is detected from the welder's real GPS, then the job runs
  await call("POST", "/api/worker/location", LUSAKA, welder.token);
  assert.equal((await call("GET", `/api/jobs/${job.id}`, undefined, custTok)).job.status, "arrived");
  await call("POST", `/api/worker/jobs/${job.id}/start`, {}, welder.token);
  assert.equal((await call("POST", `/api/worker/jobs/${job.id}/complete`, {}, welder.token)).job.status, "completed");

  // ---- pay by mobile money: 15% commission, the rest sits in the welder's wallet
  const paid = (await call("POST", `/api/jobs/${job.id}/pay`, { method: "mobile_money", provider: "MTN MoMo" }, custTok)).job;
  assert.equal(paid.payment.commission_amount, 33);
  assert.equal(paid.payment.worker_payout_amount, 187);
  assert.equal((await call("GET", "/api/worker/wallet", undefined, welder.token)).balance, 187);
  assert.equal((await call("POST", `/api/jobs/${job.id}/rate`, { rating: 5 }, custTok)).http, 200);

  // ---- second job paid in cash: commission is debited from the wallet
  await call("POST", "/api/worker/location", NEAR, welder.token);
  const j2 = (await call("POST", "/api/jobs", { skill_id: "welder", description: "Burglar bars", location: LUSAKA }, custTok)).job;
  await call("POST", `/api/worker/jobs/${j2.id}/accept`, { location: NEAR }, welder.token);
  await call("POST", `/api/worker/jobs/${j2.id}/start`, {}, welder.token);
  await call("POST", `/api/worker/jobs/${j2.id}/complete`, {}, welder.token);
  await call("POST", `/api/jobs/${j2.id}/pay`, { method: "cash" }, custTok);
  assert.equal((await call("GET", "/api/worker/wallet", undefined, welder.token)).balance, 154);

  const ov = await call("GET", "/api/admin/overview", undefined, admin.token);
  assert.equal(ov.stats.commission_earned, 66);
  assert.equal(ov.stats.jobs_paid, 2);
  console.log("All checks passed. Commission earned:", ov.stats.commission_earned);
})().catch((e) => {
  console.error("FAIL", e);
  process.exit(1);
});
