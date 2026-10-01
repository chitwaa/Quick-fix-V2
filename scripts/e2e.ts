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
  // ---- the technician can change the price while working (never silently ignored)
  const price = (body: any) => call("POST", `/api/worker/jobs/${job.id}/price`, body, welder.token);
  assert.equal((await call("POST", `/api/worker/jobs/${job.id}/start`, {}, welder.token)).http, 200);
  assert.equal((await price({ price: 5, reason: "Cheap" })).http, 400, "below K10");
  assert.match((await price({ price: 700, reason: "Gold gate" })).error, /at most K660/, "above 3x the quote is refused with a clear message");
  assert.match((await price({ price: 300 })).error, /why/, "a reason is required");
  const raised = await price({ price: 300, reason: "Extra materials needed" });
  assert.equal(raised.http, 200, JSON.stringify(raised));
  assert.equal(raised.job.final_price, 300);
  const seenPrice = (await call("GET", `/api/jobs/${job.id}`, undefined, custTok)).job;
  assert.equal(seenPrice.final_price, 300, "the customer sees the new price");
  assert.equal(seenPrice.price_reason, "Extra materials needed", "and why");
  assert.equal(seenPrice.quoted_price, 220, "next to the original");
  const restored = await price({ price: 220 });
  assert.equal(restored.job.final_price, undefined, "going back to the original clears the change");
  assert.equal(restored.job.price_reason, undefined);
  assert.equal((await call("POST", `/api/worker/jobs/${job.id}/complete`, {}, welder.token)).job.status, "completed");
  assert.equal((await price({ price: 400, reason: "Too late" })).http, 400, "no price changes after the job is complete");

  // ---- customer pays from their QuickFix balance: nothing to pay with yet, so top up first
  const topUp = (amount: number, extra: any = {}) => call("POST", "/api/customer/deposit", { amount, provider: "MTN MoMo", phone: "0966555444", ...extra }, custTok);
  const broke = await call("POST", `/api/jobs/${job.id}/pay`, {}, custTok);
  assert.equal(broke.http, 400);
  assert.match(broke.error, /Top up K220/);
  assert.equal((await topUp(5)).http, 400, "below the K10 minimum");
  assert.equal((await topUp(20000)).http, 400, "above the single-deposit limit");
  assert.equal((await topUp(100, { provider: "Cash" })).http, 400, "unknown provider");
  assert.equal((await topUp(100, { phone: "12" })).http, 400, "bad number");
  assert.equal((await call("POST", "/api/customer/deposit", { amount: 100, provider: "MTN MoMo", phone: "0966555444" }, welder.token)).http, 403, "technicians have no customer wallet");
  const dep = await topUp(100);
  assert.equal(dep.http, 200, JSON.stringify(dep));
  assert.equal(dep.balance, 100);
  assert.match(dep.reference, /^DP-/);
  assert.match((await call("POST", `/api/jobs/${job.id}/pay`, {}, custTok)).error, /Top up K120/, "K100 is not enough for K220");
  assert.equal((await topUp(900)).balance, 1000);

  // ---- pay: 15% commission, the rest sits in the welder's wallet
  const paid = (await call("POST", `/api/jobs/${job.id}/pay`, {}, custTok)).job;
  assert.equal(paid.payment.payment_method, "platform", "customers pay QuickFix, there is no cash / mobile-money choice");
  assert.equal((await call("GET", "/api/customer/profile", undefined, custTok)).balance, 780, "K220 left the customer's balance");
  assert.equal(paid.payment.commission_amount, 33);
  assert.equal(paid.payment.worker_payout_amount, 187);
  assert.equal((await call("GET", "/api/worker/wallet", undefined, welder.token)).balance, 187);
  assert.equal((await call("POST", `/api/jobs/${job.id}/rate`, { rating: 5 }, custTok)).http, 200);

  // ---- second job: also paid through the platform, the technician's share accumulates in the wallet
  await call("POST", "/api/worker/location", NEAR, welder.token);
  const j2 = (await call("POST", "/api/jobs", { skill_id: "welder", description: "Burglar bars", location: LUSAKA }, custTok)).job;
  await call("POST", `/api/worker/jobs/${j2.id}/accept`, { location: NEAR }, welder.token);
  await call("POST", `/api/worker/jobs/${j2.id}/start`, {}, welder.token);
  const done2 = await call("POST", `/api/worker/jobs/${j2.id}/complete`, { final_price: 260, reason: "Extra burglar bars" }, welder.token);
  assert.equal(done2.job.final_price, 260, "the price can also be set when completing");
  await call("POST", `/api/jobs/${j2.id}/pay`, {}, custTok);
  assert.equal((await call("GET", "/api/worker/wallet", undefined, welder.token)).balance, 408, "187 + (260 less 15%)");

  // ---- customer wallet: profile, withdrawal
  const prof = await call("GET", "/api/customer/profile", undefined, custTok);
  assert.equal(prof.balance, 520);
  assert.equal(prof.trips, 2);
  assert.equal(prof.spent, 480);
  assert.deepEqual(prof.transactions.map((t: any) => t.type), ["payment", "payment", "deposit", "deposit"]);
  assert.equal((await call("POST", "/api/customer/withdraw", { amount: 600, provider: "MTN MoMo", phone: "0966555444" }, custTok)).http, 400, "more than the balance");
  const cwd = await call("POST", "/api/customer/withdraw", { amount: 20, provider: "Airtel Money", phone: "0966555444" }, custTok);
  assert.equal(cwd.balance, 500);
  assert.equal(cwd.transactions[0].amount, -20);

  // ---- simulated withdrawal
  const wd = { amount: 100, provider: "MTN MoMo", phone: "0977123456" };
  assert.equal((await call("POST", "/api/worker/withdraw", { ...wd, amount: 5 }, welder.token)).http, 400, "below minimum");
  assert.equal((await call("POST", "/api/worker/withdraw", { ...wd, amount: 500 }, welder.token)).http, 400, "more than the balance");
  assert.equal((await call("POST", "/api/worker/withdraw", { ...wd, provider: "Cash" }, welder.token)).http, 400, "unknown provider");
  assert.equal((await call("POST", "/api/worker/withdraw", { ...wd, phone: "12" }, welder.token)).http, 400, "bad number");
  assert.equal((await call("POST", "/api/worker/withdraw", wd, custTok)).http, 403, "customers cannot withdraw");
  const out = await call("POST", "/api/worker/withdraw", wd, welder.token);
  assert.equal(out.http, 200, JSON.stringify(out));
  assert.equal(out.balance, 308);
  assert.equal(out.total_withdrawn, 100);
  assert.match(out.reference, /^WD-/);
  assert.equal(out.transactions[0].type, "withdrawal");
  assert.equal(out.transactions[0].amount, -100);
  assert.equal((await call("POST", "/api/worker/withdraw", { ...wd, amount: 308.01 }, welder.token)).http, 400, "cannot overdraw");
  assert.equal((await call("POST", "/api/worker/withdraw", { ...wd, amount: 308 }, welder.token)).balance, 0, "can empty the wallet");

  // ---- new technician: next of kin is required, and the uploaded profile photo is what customers see
  const tech = await register("0966333222", "worker", "New Plumber");
  const img = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
  const docs = { nrcFront: { dataUrl: img }, nrcBack: { dataUrl: img }, certificate: { dataUrl: img }, proofOfAddress: { dataUrl: img }, profilePhoto: { dataUrl: "data:image/jpeg;base64,PROFILEPIC" } };
  const form = {
    full_name: "New Plumber", national_id_number: "123456/10/1", skill_ids: ["plumber"], years_experience: 5, docs,
    email: "plumber@example.com", dob: "1990-04-12", address: "Plot 12 Kabulonga", province: "Lusaka", city: "Lusaka",
    service_areas: "Kabulonga, Roma", skills_text: "Leak detection", rates: "From K150", previous_work: "Fixed 40 houses", bio: "Reliable plumber",
  };
  assert.equal((await call("POST", "/api/worker/apply", form, tech.token)).http, 400, "next of kin missing");
  const kin = { name: "Mary Banda", relationship: "Sister", phone: "0955 111 222" };
  assert.equal((await call("POST", "/api/worker/apply", { ...form, next_of_kin: { ...kin, phone: "0966333222" } }, tech.token)).http, 400, "kin cannot share the technician's number");
  assert.equal((await call("POST", "/api/worker/apply", { ...form, next_of_kin: { ...kin, phone: "abc" } }, tech.token)).http, 400, "kin number must be valid");
  assert.equal((await call("POST", "/api/worker/apply", { ...form, next_of_kin: kin }, tech.token)).http, 200);
  const app = (await call("GET", "/api/admin/overview", undefined, admin.token)).applications.find((a: any) => a.name === "New Plumber");
  assert.deepEqual(app.next_of_kin, { name: "Mary Banda", relationship: "Sister", phone: "+260955111222" }, "admin sees the next of kin");
  // the review screen gets everything that was submitted, with every document inline
  const detail = await call("GET", `/api/admin/applications/${tech.user.id}`, undefined, admin.token);
  assert.equal(detail.http, 200, JSON.stringify(detail).slice(0, 200));
  assert.equal(detail.name, "New Plumber");
  assert.match(detail.application_id, /^TECH-\d{4}-[A-Z0-9]{5}$/);
  assert.deepEqual(detail.details, { email: "plumber@example.com", dob: "1990-04-12", address: "Plot 12 Kabulonga", province: "Lusaka", city: "Lusaka", service_areas: "Kabulonga, Roma", skills_text: "Leak detection", rates: "From K150", previous_work: "Fixed 40 houses" });
  assert.deepEqual(detail.trades, ["Plumber"]);
  assert.equal(detail.docs.length, 5, "all five uploaded documents come back");
  assert.ok(detail.docs.every((d: any) => d.data_url.startsWith("data:image/")), "with their image data inline");
  assert.equal(detail.docs.find((d: any) => d.type === "profilePhoto").data_url, "data:image/jpeg;base64,PROFILEPIC");
  assert.equal(detail.next_of_kin.phone, "+260955111222");
  assert.equal((await call("GET", `/api/admin/applications/${tech.user.id}`, undefined, custTok)).http, 403, "only admins");
  assert.equal((await call("GET", "/api/admin/applications/nobody", undefined, admin.token)).http, 404);
  assert.equal(app.has_photo, true);
  await call("POST", `/api/admin/workers/${tech.user.id}/review`, { approve: true }, admin.token);
  await call("POST", "/api/worker/availability", { online: true, location: NEAR }, tech.token);
  const j3 = (await call("POST", "/api/jobs", { skill_id: "plumber", description: "Leaking tap", location: LUSAKA }, custTok)).job;
  await call("POST", `/api/worker/jobs/${j3.id}/accept`, { location: NEAR }, tech.token);
  const seen = (await call("GET", `/api/jobs/${j3.id}`, undefined, custTok)).job;
  assert.equal(seen.worker.has_photo, true);
  assert.equal((await call("GET", `/api/workers/${tech.user.id}/photo`, undefined, custTok)).data_url, "data:image/jpeg;base64,PROFILEPIC", "customer sees the uploaded photo");
  assert.equal((await call("GET", `/api/workers/${tech.user.id}/photo`, undefined, tech.token)).http, 200, "the technician sees their own");
  assert.equal((await call("GET", `/api/workers/${tech.user.id}/photo`, undefined, cust.token)).http, 404, "unrelated customers do not");
  assert.equal((await call("POST", "/api/worker/photo", { dataUrl: "data:text/html;base64,AAAA" }, tech.token)).http, 400);
  assert.equal((await call("POST", "/api/worker/photo", { dataUrl: "data:image/png;base64,NEWPIC" }, tech.token)).http, 200);
  assert.equal((await call("GET", `/api/workers/${tech.user.id}/photo`, undefined, custTok)).data_url, "data:image/png;base64,NEWPIC", "a new photo replaces the old one");
  await call("POST", `/api/jobs/${j3.id}/cancel`, {}, custTok);

  // ---- fastest finger first: every eligible technician sees the request, nobody is ranked, distance only gates
  const makePlumber = async (phone: string, name: string, loc: { lat: number; lng: number }) => {
    const t = await register(phone, "worker", name);
    const ap = await call("POST", "/api/worker/apply", { ...form, full_name: name, next_of_kin: { name: "Kin Person", relationship: "Friend", phone: "0955000999" } }, t.token);
    assert.equal(ap.http, 200, JSON.stringify(ap));
    await call("POST", `/api/admin/workers/${t.user.id}/review`, { approve: true }, admin.token);
    assert.equal((await call("POST", "/api/worker/availability", { online: true, location: loc }, t.token)).is_available, true);
    return t;
  };
  const p2 = await makePlumber("0966444555", "Second Plumber", { lat: LUSAKA.lat + 0.005, lng: LUSAKA.lng }); // ~0.5 km
  const p3 = await makePlumber("0966666777", "Far Plumber", { lat: LUSAKA.lat + 0.09, lng: LUSAKA.lng }); // ~10 km, outside the 5 km radius
  await call("POST", "/api/worker/location", NEAR, tech.token); // keep the first plumber's location fresh (~1.1 km)

  const r1 = (await call("POST", "/api/jobs", { skill_id: "plumber", description: "Blocked sink", location: LUSAKA }, custTok)).job;
  assert.equal(r1.status, "searching");
  assert.equal(r1.notified, 2, "both plumbers in range are notified at once, the one 10 km away is not");
  assert.ok((await call("GET", "/api/worker/state", undefined, tech.token)).offer, "plumber 1 sees it");
  assert.ok((await call("GET", "/api/worker/state", undefined, p2.token)).offer, "plumber 2 sees it at the same time");
  assert.equal((await call("GET", "/api/worker/state", undefined, p3.token)).offer, null, "10 km away: never offered");
  assert.equal((await call("POST", `/api/worker/jobs/${r1.id}/accept`, { location: NEAR }, p3.token)).http, 409, "cannot grab a job outside your radius");
  assert.equal((await call("POST", `/api/worker/jobs/${r1.id}/accept`, { location: LUSAKA }, p2.token)).http, 200, "first to accept wins");
  const late = await call("POST", `/api/worker/jobs/${r1.id}/accept`, { location: NEAR }, tech.token);
  assert.equal(late.http, 409);
  assert.match(late.error, /first/, "the slower plumber is told someone else got there first");
  assert.equal((await call("GET", "/api/worker/state", undefined, tech.token)).offer, null, "and the offer disappears for them");
  assert.equal((await call("GET", `/api/jobs/${r1.id}`, undefined, custTok)).job.worker.name, "Second Plumber");
  await call("POST", `/api/jobs/${r1.id}/cancel`, {}, custTok);

  // a decline only removes it for that technician; when everyone in range has declined the request lapses
  const r2 = (await call("POST", "/api/jobs", { skill_id: "plumber", description: "Leaking pipe", location: LUSAKA }, custTok)).job;
  assert.equal(r2.notified, 2);
  await call("POST", `/api/worker/jobs/${r2.id}/decline`, {}, tech.token);
  assert.equal((await call("GET", "/api/worker/state", undefined, tech.token)).offer, null);
  assert.ok((await call("GET", "/api/worker/state", undefined, p2.token)).offer, "the other plumber still sees it");
  assert.equal((await call("GET", `/api/jobs/${r2.id}`, undefined, custTok)).job.notified, 1);
  await call("POST", `/api/worker/jobs/${r2.id}/decline`, {}, p2.token);
  assert.equal((await call("GET", `/api/jobs/${r2.id}`, undefined, custTok)).job.status, "unmatched", "everyone in range declined");
  const r3 = (await call("POST", `/api/jobs/${r2.id}/retry`, {}, custTok)).job;
  assert.equal(r3.status, "searching", "searching again clears the declines");
  await call("POST", `/api/jobs/${r2.id}/cancel`, {}, custTok);

  // two technicians tap Accept in the same instant: exactly one gets the job
  const r4 = (await call("POST", "/api/jobs", { skill_id: "plumber", description: "Broken tap", location: LUSAKA }, custTok)).job;
  const race = await Promise.all([
    call("POST", `/api/worker/jobs/${r4.id}/accept`, { location: NEAR }, tech.token),
    call("POST", `/api/worker/jobs/${r4.id}/accept`, { location: LUSAKA }, p2.token),
  ]);
  assert.deepEqual(race.map((r) => r.http).sort(), [200, 409], `exactly one winner: ${race.map((r) => r.http)}`);
  const winner = (await call("GET", `/api/jobs/${r4.id}`, undefined, custTok)).job.worker.name;
  assert.ok(["Real Plumber", "New Plumber", "Second Plumber"].includes(winner));
  await call("POST", `/api/jobs/${r4.id}/cancel`, {}, custTok);

  // ---- admins can add (and remove) other admins
  const newAdmin = { name: "Second Admin", email: "Second@Example.com", password: "another long password" };
  assert.equal((await call("POST", "/api/admin/admins", newAdmin, custTok)).http, 403, "only admins can add admins");
  assert.equal((await call("POST", "/api/admin/admins", { ...newAdmin, password: "short" }, admin.token)).http, 400);
  assert.equal((await call("POST", "/api/admin/admins", { ...newAdmin, email: "nope" }, admin.token)).http, 400);
  assert.equal((await call("POST", "/api/admin/admins", newAdmin, admin.token)).http, 200);
  assert.equal((await call("POST", "/api/admin/admins", newAdmin, admin.token)).http, 409, "duplicate email");
  assert.equal((await call("POST", "/api/admin/admins", { ...newAdmin, email: "boss@example.com" }, admin.token)).http, 409, "cannot shadow the server-configured admin");
  const a2 = await call("POST", "/api/auth/admin-login", { email: "second@example.com", password: "another long password" });
  assert.equal(a2.http, 200, JSON.stringify(a2));
  assert.equal((await call("GET", "/api/admin/overview", undefined, a2.token)).http, 200, "the new admin has full access");
  const list = (await call("GET", "/api/admin/admins", undefined, admin.token)).admins;
  assert.equal(list.length, 2);
  const seeded = list.find((a: any) => a.email === "boss@example.com");
  const added = list.find((a: any) => a.email === "second@example.com");
  assert.equal(added.can_remove, true);
  assert.equal(seeded.can_remove, false);
  assert.equal((await call("POST", `/api/admin/admins/${seeded.id}/remove`, {}, a2.token)).http, 400, "server-configured admins can't be removed from the dashboard");
  assert.equal((await call("POST", `/api/admin/admins/${added.id}/remove`, {}, a2.token)).http, 400, "can't remove yourself");
  assert.equal((await call("POST", `/api/admin/admins/${added.id}/remove`, {}, admin.token)).http, 200);
  assert.equal((await call("GET", "/api/admin/overview", undefined, a2.token)).http, 401, "a removed admin loses access immediately");
  assert.equal((await call("POST", "/api/auth/admin-login", { email: "second@example.com", password: "another long password" })).http, 400);

  const ov = await call("GET", "/api/admin/overview", undefined, admin.token);
  assert.equal(ov.stats.commission_earned, 72);
  assert.equal(ov.stats.jobs_paid, 2);
  assert.equal(ov.stats.withdrawn, 408);
  assert.equal(ov.stats.customer_balances, 500, "customer money held by QuickFix");
  console.log("All checks passed. Commission earned:", ov.stats.commission_earned);
})().catch((e) => {
  console.error("FAIL", e);
  process.exit(1);
});
