process.env.QF_STORE ??= "memory";
process.env.ADMIN_EMAIL = "Boss@Example.com";
process.env.ADMIN_PASSWORD = "correct horse battery";
process.env.SEED_WORKER_PHONE = "0977123456";
process.env.SEED_WORKER_NAME = "Patrick Nkhoma";
import { handle } from "../server/app";
import { advanceJob } from "../server/engine";
import assert from "assert";

async function call(method: string, path: string, body?: any, token?: string, query: Record<string, string> = {}) {
  const r = await handle({ method, path, query, body, headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { ...(r.body as any), http: r.status };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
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
  assert.equal(acc.job.status, "negotiating", "accepting opens a price discussion; nobody travels yet");
  assert.equal(acc.job.customer.phone, undefined, "the technician never sees the customer's number");
  const track = (await call("GET", `/api/jobs/${job.id}`, undefined, custTok)).job;
  assert.equal(track.status, "negotiating");
  assert.equal(track.worker.name, "Patrick Nkhoma");
  assert.equal(track.worker.phone, undefined, "the customer never sees the technician's number");
  assert.ok(!JSON.stringify(track).includes("977123456"), "the number appears nowhere in what the customer receives");
  assert.ok(track.worker.distance_km > 1 && track.worker.eta_sec > 0, "distance + ETA from the real GPS position");
  assert.equal(track.quoted_price, 220, "the starting price is the minimum");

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

  // contact details are hidden so the deal can't move off the platform
  const masked = await call("POST", `/api/jobs/${job.id}/messages`, { text: "call me on 0977 123 456 or mail me a@b.com or whatsapp me, it is K250" }, welder.token);
  assert.equal(masked.message.text, "call me on [number hidden] or mail me [email hidden] or [app hidden] me, it is K250", "prices stay, contact details go");

  // ---- deposits: how a customer puts money into QuickFix
  const topUp = (amount: number, extra: any = {}) => call("POST", "/api/customer/deposit", { amount, provider: "MTN MoMo", phone: "0966555444", ...extra }, custTok);
  assert.equal((await topUp(5)).http, 400, "below the K10 minimum");
  assert.equal((await topUp(20000)).http, 400, "above the single-deposit limit");
  assert.equal((await topUp(100, { provider: "Cash" })).http, 400, "unknown provider");
  assert.equal((await topUp(100, { phone: "12" })).http, 400, "bad number");
  assert.equal((await call("POST", "/api/customer/deposit", { amount: 100, provider: "MTN MoMo", phone: "0966555444" }, welder.token)).http, 403, "technicians have no customer wallet");

  // ---- price negotiation: the starting price is the minimum, both sides must agree, then it is locked
  const propose = (tok: string, price: number, id = job.id) => call("POST", `/api/jobs/${id}/price/propose`, { price }, tok);
  const acceptPrice = (tok: string, id = job.id) => call("POST", `/api/jobs/${id}/price/accept`, {}, tok);
  assert.equal((await call("POST", `/api/worker/jobs/${job.id}/arrived`, {}, welder.token)).http, 400, "can't claim to have arrived before a price is agreed and the trip started");
  assert.equal((await propose(custTok, 200)).http, 400, "below the starting price");
  assert.match((await propose(custTok, 700)).error, /at most K660/);
  assert.equal((await propose(cust.token, 300)).http, 404, "outsiders can't negotiate");
  assert.equal((await acceptPrice(custTok)).http, 400, "nothing to accept yet");
  assert.equal((await propose(welder.token, 300)).job.proposal.by, "worker");
  assert.equal((await acceptPrice(welder.token)).http, 400, "you can't accept your own proposal");
  const seenProposal = (await call("GET", `/api/jobs/${job.id}`, undefined, custTok)).job;
  assert.deepEqual(seenProposal.proposal, { price: 300, by: "worker" });
  assert.equal(seenProposal.agreed_price, undefined);

  // ---- agreement needs the money: a customer can only agree a price their available balance covers
  const broke = await propose(custTok, 220);
  assert.equal(broke.http, 400, "K0 balance can't agree K220");
  assert.match(broke.error, /Top up K220.00 to agree on K220/);
  const brokeAccept = await acceptPrice(custTok);
  assert.equal(brokeAccept.http, 400, "nor accept the technician's K300");
  assert.match(brokeAccept.error, /Top up K300.00/);
  const dep = await topUp(100);
  assert.equal(dep.http, 200, JSON.stringify(dep));
  assert.equal(dep.balance, 100);
  assert.match(dep.reference, /^DP-/);
  assert.match((await propose(custTok, 220)).error, /Top up K120.00/, "K100 still falls short of K220");
  assert.equal((await topUp(900)).balance, 1000, "K1000 now covers it");
  assert.equal((await propose(custTok, 220)).job.proposal.by, "customer", "the customer counters back down to the minimum");
  const agreed = await acceptPrice(welder.token);
  assert.equal(agreed.job.agreed_price, 220);
  assert.equal(agreed.job.proposal, undefined);
  assert.equal(agreed.job.status, "accepted", "agreeing the price sends the technician off: no extra confirm step");
  assert.equal((await call("GET", "/api/customer/profile", undefined, custTok)).held, 220, "agreeing sets the K220 aside straight away");
  assert.equal((await propose(custTok, 300)).http, 400, "locked: the customer can't change it");
  assert.equal((await propose(welder.token, 300)).http, 400, "locked: the technician can't change it");
  assert.equal((await acceptPrice(custTok)).http, 400);
  assert.equal((await call("POST", `/api/worker/jobs/${job.id}/depart`, {}, welder.token)).http, 404, "there is no separate depart step any more");
  assert.equal((await call("POST", `/api/worker/jobs/${job.id}/release`, {}, welder.token)).http, 400, "once agreed the technician is committed and can't let the job go");
  const onTheWay = (await call("GET", `/api/jobs/${job.id}`, undefined, custTok)).job;
  assert.equal(onTheWay.status, "accepted", "the customer sees the technician coming");
  assert.ok(onTheWay.worker.eta_sec > 0 && onTheWay.worker.distance_km > 1, "with distance and ETA from the first moment");
  assert.equal((await call("GET", "/api/worker/state", undefined, welder.token)).active_job.status, "accepted", "and the technician is navigating");
  assert.equal((await propose(custTok, 300)).http, 400, "and the price is still locked on the road");

  // ---- arrival is detected from the welder's real GPS, then the job runs
  await call("POST", "/api/worker/location", LUSAKA, welder.token);
  assert.equal((await call("GET", `/api/jobs/${job.id}`, undefined, custTok)).job.status, "arrived");
  assert.equal((await call("POST", `/api/worker/jobs/${job.id}/start`, {}, welder.token)).http, 200);
  assert.equal((await propose(custTok, 300)).http, 400, "still locked while working");
  assert.equal((await call("POST", `/api/worker/jobs/${job.id}/price`, { price: 400, reason: "x" }, welder.token)).http, 404, "there is no way to change the price after agreeing");
  const finished = await call("POST", `/api/worker/jobs/${job.id}/complete`, { final_price: 999 }, welder.token);
  assert.equal(finished.job.status, "completed");
  assert.equal(finished.job.final_price, 220, "completion can't override the agreed price either");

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
  assert.equal((await propose(custTok, 260, j2.id)).job.proposal.price, 260);
  const auto = await propose(welder.token, 260, j2.id);
  assert.equal(auto.job.agreed_price, 260, "proposing the same price the other side proposed is an agreement");
  assert.equal(auto.job.status, "accepted", "and it starts the trip just the same");
  await call("POST", `/api/worker/jobs/${j2.id}/start`, {}, welder.token);
  // the money agreed for a job in progress can't be withdrawn out from under the technician
  const heldNow = await call("GET", "/api/customer/profile", undefined, custTok);
  assert.equal(heldNow.held, 260, "the agreed K260 is set aside");
  const sneaky = await call("POST", "/api/customer/withdraw", { amount: heldNow.balance, provider: "MTN MoMo", phone: "0966555444" }, custTok);
  assert.equal(sneaky.http, 400);
  assert.match(sneaky.error, /K260 is set aside/);
  const done2 = await call("POST", `/api/worker/jobs/${j2.id}/complete`, {}, welder.token);
  assert.equal(done2.job.final_price, 260, "the agreed price is what gets charged");
  await call("POST", `/api/jobs/${j2.id}/pay`, {}, custTok);
  assert.equal((await call("GET", "/api/worker/wallet", undefined, welder.token)).balance, 408, "187 + (260 less 15%)");

  // ---- customer wallet: profile, withdrawal
  const prof = await call("GET", "/api/customer/profile", undefined, custTok);
  assert.equal(prof.balance, 520);
  assert.equal(prof.held, 0, "nothing is set aside once the jobs are paid");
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

  // online technicians are drawn on the customer's map: rounded positions, opaque ids, free technicians only
  const map = await call("GET", "/api/nearby", undefined, custTok, { skill_id: "plumber", lat: String(LUSAKA.lat), lng: String(LUSAKA.lng) });
  assert.equal(map.technicians.length, 2, "two plumbers within 10 km are shown, the one 10+ km away is not");
  assert.equal(map.count, 2);
  assert.ok(map.technicians.every((t: any) => t.in_range && t.id.length === 10 && !t.id.startsWith("u_") && String(t.lat).split(".")[1].length <= 3));
  assert.equal((await call("GET", "/api/nearby", undefined, custTok, { skill_id: "plumber" })).technicians.length, 3, "without a position nothing is filtered by distance");
  assert.equal((await call("GET", "/api/nearby", undefined, custTok, { skill_id: "painter", lat: String(LUSAKA.lat), lng: String(LUSAKA.lng) })).technicians.length, 0, "the trade filter works");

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
  assert.equal((await call("GET", `/api/jobs/${r1.id}`, undefined, custTok)).job.status, "negotiating");
  assert.equal((await call("GET", "/api/nearby", undefined, custTok, { skill_id: "plumber" })).technicians.length, 2, "a technician on a job leaves the map");
  assert.equal((await call("POST", `/api/jobs/${r1.id}/cancel`, {}, custTok)).job.status, "cancelled", "the customer can cancel while negotiating");
  const afterCancel = await call("GET", "/api/worker/state", undefined, p2.token);
  assert.equal(afterCancel.active_job, null, "the technician is free again");
  assert.equal((await call("GET", `/api/jobs/${r1.id}`, undefined, p2.token)).job.status, "cancelled", "and can still read why the job ended");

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

  // a technician who can't agree a price lets go, and the request goes back out to the others
  const r5 = (await call("POST", "/api/jobs", { skill_id: "plumber", description: "Geyser leak", location: LUSAKA }, custTok)).job;
  assert.equal((await call("POST", `/api/worker/jobs/${r5.id}/accept`, { location: NEAR }, p2.token)).job.status, "negotiating");
  await call("POST", `/api/jobs/${r5.id}/messages`, { text: "How much for the geyser?" }, custTok);
  assert.equal((await call("POST", `/api/worker/jobs/${r5.id}/release`, {}, tech.token)).http, 404, "only the technician on the job can release it");
  assert.equal((await call("POST", `/api/worker/jobs/${r5.id}/release`, {}, p2.token)).http, 200);
  const relisted = (await call("GET", `/api/jobs/${r5.id}`, undefined, custTok)).job;
  assert.equal(relisted.status, "searching", "back to searching");
  assert.equal(relisted.worker, undefined);
  assert.equal(relisted.notified, 1, "the one who let go is not offered it again, the other plumber is");
  assert.equal((await call("GET", `/api/jobs/${r5.id}/messages`, undefined, custTok)).messages.length, 0, "the old conversation is cleared");
  assert.equal((await call("GET", "/api/worker/state", undefined, p2.token)).offer, null);
  assert.ok((await call("GET", "/api/worker/state", undefined, tech.token)).offer, "the other plumber gets the offer");
  await call("POST", `/api/jobs/${r5.id}/cancel`, {}, custTok);

  // ---- uploads are only ever real images / PDFs: anything else could carry script into the admin's browser
  const evil = await register("0966777888", "worker", "Evil Applicant");
  const kinOk = { name: "Kin Person", relationship: "Friend", phone: "0955000999" };
  const tryApply = (docOverride: any) => call("POST", "/api/worker/apply", { ...form, full_name: "Evil Applicant", next_of_kin: kinOk, docs: { ...docs, ...docOverride } }, evil.token);
  assert.equal((await tryApply({ profilePhoto: { dataUrl: 'data:image/png;base64,AAAA"><img src=x onerror=alert(1)>' } })).http, 400, "quotes and tags in an image string are refused");
  assert.equal((await tryApply({ profilePhoto: { dataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" } })).http, 400, "SVG can carry script, so it is refused");
  assert.equal((await tryApply({ certificate: { dataUrl: "data:text/html;base64,PHNjcmlwdD4=" } })).http, 400, "so is HTML");
  assert.equal((await tryApply({ previousWork: [{ dataUrl: "data:image/png;base64,AAAA" }, { dataUrl: "javascript:alert(1)" }] })).http, 400, "one bad file in a list refuses the whole application");
  assert.equal((await call("POST", "/api/worker/photo", { dataUrl: "data:image/png;base64,AAAA'));alert(1);//" }, tech.token)).http, 400, "same for a changed profile photo");
  assert.equal((await tryApply({ certificate: { dataUrl: "data:application/pdf;base64,JVBERi0xLjQ=" } })).http, 200, "a real PDF is fine");
  assert.equal((await call("POST", "/api/auth/lookup", { phone: "0966777888" }, undefined)).name, undefined, "looking up a number never reveals a name");

  // ---- letting a job go clears everything agreed with that technician, so the next one starts fresh
  const r6 = (await call("POST", "/api/jobs", { skill_id: "plumber", description: "Shower drain", location: LUSAKA }, custTok)).job;
  await call("POST", `/api/worker/jobs/${r6.id}/accept`, { location: NEAR }, p2.token);
  // the customer offers K200, then pulls their money out before the technician says yes: the technician is told, not left to travel
  assert.equal((await propose(custTok, 200, r6.id)).job.proposal.by, "customer");
  const balNow = (await call("GET", "/api/customer/profile", undefined, custTok)).balance;
  assert.equal((await call("POST", "/api/customer/withdraw", { amount: balNow - 50, provider: "MTN MoMo", phone: "0966555444" }, custTok)).http, 200);
  const cantCover = await acceptPrice(p2.token, r6.id);
  assert.equal(cantCover.http, 400);
  assert.match(cantCover.error, /customer's balance doesn't cover K200/);
  assert.equal((await topUp(balNow - 50)).http, 200, "the customer puts the money back");
  await call("POST", `/api/worker/jobs/${r6.id}/release`, {}, p2.token); // the technician can't agree with the customer, so lets it go
  const fresh = (await call("GET", `/api/jobs/${r6.id}`, undefined, custTok)).job;
  assert.equal(fresh.status, "searching");
  assert.equal(fresh.agreed_price, undefined);
  assert.equal(fresh.final_price, undefined);
  assert.equal(fresh.proposal, undefined, "the old technician's proposal is gone");
  await call("POST", `/api/worker/jobs/${r6.id}/accept`, { location: NEAR }, tech.token);
  const next = (await call("GET", `/api/jobs/${r6.id}`, undefined, custTok)).job;
  assert.equal(next.status, "negotiating", "the next technician starts a fresh negotiation: nobody travels on the previous price");
  assert.equal(next.proposal, undefined);
  assert.equal(next.agreed_price, undefined);
  await call("POST", `/api/jobs/${r6.id}/cancel`, {}, custTok);

  // ---- a negotiation nobody finishes doesn't trap the customer and technician forever
  process.env.NEGOTIATION_MIN = "0.02"; // 1.2 seconds
  const r7 = (await call("POST", "/api/jobs", { skill_id: "plumber", description: "Stalled", location: LUSAKA }, custTok)).job;
  await call("POST", `/api/worker/jobs/${r7.id}/accept`, { location: NEAR }, p2.token);
  await propose(p2.token, 200, r7.id); // the customer never answers
  await sleep(1500);
  const stalled = (await call("GET", `/api/jobs/${r7.id}`, undefined, custTok)).job;
  assert.equal(stalled.status, "searching", "a stalled negotiation goes back out to other technicians");
  assert.equal(stalled.agreed_price, undefined);
  assert.equal((await call("GET", "/api/worker/state", undefined, p2.token)).active_job, null, "the technician is free again");
  assert.equal((await call("GET", "/api/worker/state", undefined, p2.token)).offer, null, "and isn't offered the same job again");
  delete process.env.NEGOTIATION_MIN;
  await call("POST", `/api/jobs/${r7.id}/cancel`, {}, custTok);

  // a price agreed under the old "technician confirms, then goes" flow (a job in flight during an upgrade) still sets off by itself
  const now = Date.now();
  const oldDb: any = { workers: { w1: { user_id: "w1" } }, presence: { w1: { lat: NEAR.lat, lng: NEAR.lng, at: now } }, jobs: {} };
  const oldJob: any = { id: "old", status: "negotiating", worker_id: "w1", agreed_price: 200, accepted_at: now, location: LUSAKA, tried: [] };
  assert.equal(advanceJob(oldDb, oldJob, now), true);
  assert.equal(oldJob.status, "accepted");
  assert.deepEqual(oldJob.worker_start, NEAR, "starting from where the technician actually is");
  assert.equal(oldJob.departed_at, now);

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

  // ---- an admin withdraws QuickFix's own earnings (the commission), simulated
  const adminWd = (tok: string, body: any) => call("POST", "/api/admin/withdraw", { provider: "MTN MoMo", phone: "0971111111", ...body }, tok);
  assert.equal((await call("GET", "/api/admin/overview", undefined, admin.token)).earnings.available, 72, "all K72 of commission is available");
  assert.equal((await adminWd(custTok, { amount: 30 })).http, 403, "only admins");
  assert.equal((await adminWd(admin.token, { amount: 5 })).http, 400, "below the K10 minimum");
  assert.match((await adminWd(admin.token, { amount: 100 })).error, /Only K72.00/, "more than the commission earned is refused");
  assert.equal((await adminWd(admin.token, { amount: 30, provider: "Cash" })).http, 400, "unknown provider");
  assert.equal((await adminWd(admin.token, { amount: 30, phone: "12" })).http, 400, "bad number");
  const wd1 = await adminWd(admin.token, { amount: 30 });
  assert.equal(wd1.http, 200, JSON.stringify(wd1));
  assert.match(wd1.reference, /^PW-/);
  assert.equal(wd1.earnings.available, 42);
  assert.equal(wd1.earnings.withdrawn, 30);
  assert.equal(wd1.earnings.total_commission, 72, "the commission earned doesn't change when it is withdrawn");
  assert.equal(wd1.earnings.transactions[0].admin_name, "QuickFix Admin");
  assert.equal((await adminWd(admin.token, { amount: 42 })).earnings.available, 0, "can take the rest");
  assert.equal((await adminWd(admin.token, { amount: 10 })).http, 400, "nothing left");
  const afterWd = await call("GET", "/api/admin/overview", undefined, admin.token);
  assert.equal(afterWd.earnings.transactions.length, 2);
  assert.equal(afterWd.stats.commission_earned, 72);
  assert.equal(afterWd.stats.commission_available, 0);

  // ---- sessions expire after inactivity, and stay alive while the app is really being used
  const me = (tok: string, headers: Record<string, string> = {}) => handle({ method: "GET", path: "/api/me", query: {}, body: undefined, headers: { authorization: `Bearer ${tok}`, ...headers } });
  process.env.SESSION_IDLE_MIN = "0.05"; // 3 seconds
  const short = await signIn("0977111222");
  await sleep(1700); // more than half the window has passed
  const quiet = await me(short.token);
  assert.equal(quiet.status, 200);
  assert.equal(quiet.headers?.["x-session-token"], undefined, "no refresh without real activity");
  const active = await me(short.token, { "x-activity": "1" });
  assert.ok(active.headers?.["x-session-token"], "a fresh token is issued while the person is active");
  const renewed = active.headers!["x-session-token"];
  await sleep(1700); // the original token is now past its end, the renewed one is not
  const gone = await me(short.token);
  assert.equal(gone.status, 401);
  assert.match((gone.body as any).error, /inactivity/, "the person is told why they were signed out");
  assert.equal((await me(renewed)).status, 200, "the renewed session carries on");
  await sleep(3200);
  assert.equal((await me(renewed)).status, 401, "and ends once they stop");
  process.env.SESSION_IDLE_MIN = "60"; // a token issued under a much longer policy is not honoured
  const longLived = await signIn("0977111222");
  delete process.env.SESSION_IDLE_MIN;
  assert.equal((await me(longLived.token)).status, 401, "old long-lived tokens are refused");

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
