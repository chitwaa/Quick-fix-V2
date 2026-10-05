import type { JobView, LatLng, OfferView, WalletSummary, Worker } from "../../../shared/types";
import { $, api, beep, confirmSignOut, countUp, esc, fmtDist, fmtEta, forgetPhoto, haversineKm, hydratePhotos, icon, money, moneySheet, openSheet, photoToDataUrl, poll, requireRole, setSheet, toast, watchIdle } from "../lib";
import { getPosition, locationHelpHtml, onLocationAllowed, watchDevicePosition, type LocFail } from "../locate";
import { centerOn, fit, GlideMarker, keepInView, makeMap, routeLine } from "../map";
import { chatButton, chatReset, chatSync } from "../chat";
import { bindNego, negoHtml, negoKey } from "../nego";
import { fetchRoute, NavSession, speakDistance, type NavState } from "../nav";
import { onVoiceChange, primeVoice, say, setVoiceEnabled, stopVoice, voiceBlocked, voiceEnabled, voiceSupported } from "../voice";

type ClientWorker = Omit<Worker, "docs"> & {
  docs: { id: string; type: string; label: string; review_status: string }[];
};
interface State {
  user: { full_name: string; phone: string };
  worker: ClientWorker | null;
  now: number;
  active_job: JobView | null;
  offer: OfferView | null;
  today: { earnings: number; commission: number; jobs: number };
  config: { commission_rate: number };
}

const user = requireRole("worker");
const sheet = $("#sheet");
const toggle = $<HTMLInputElement>("#onlineToggle");
const walletPill = $("#walletPill");
const menuBtn = $("#menuBtn");
menuBtn.textContent = (user.full_name || "?")[0].toUpperCase();
menuBtn.addEventListener("click", () => {
  // Avatar -> profile tab when idle; mid-job or before verification go straight to sign-out.
  if (state?.worker?.verification_status === "verified" && !state.active_job) {
    tab = "profile";
    renderKey = "";
    paintView();
  } else confirmSignOut(user.full_name);
});

let map: L.Map;
let me: GlideMarker;
let custPin: GlideMarker | null = null;
let line: L.Polyline | null = null;
let myPos: LatLng = { lat: -15.4167, lng: 28.2833 };
let realGps = false;
let state: State;
let tab: "work" | "earnings" | "profile" = "work";
let renderKey = "";
let offerShown = "";
let offerTimer = 0;
let heartbeat = 0;
let lastJobId = "";
let lastStatus = "";
let lastNego = "";
let startDist = 0;
let fitted = false;
let clockOffset = 0;
let centered = false;

const render = (html: string) => setSheet(sheet, html);
const badge = (name: string, tone = "") => `<div class="icon-badge ${tone}">${icon(name)}</div>`;

/* ------------------------------------------------------------ location */

/** A real position from the phone. Until the first one arrives, myPos is only a map default and is never sent. */
function gotFix(p: LatLng) {
  const first = !realGps;
  myPos = p;
  realGps = true;
  me.moveTo(myPos, first ? 1 : 800);
  if (first && !state?.active_job) centerOn(map, myPos);
  onPosition();
}

let stopGps: (() => void) | null = null;
function watchGps() {
  if (stopGps) return; // one watcher only, however many times the technician goes online
  stopGps = watchDevicePosition(gotFix);
}

function startHeartbeat() {
  clearInterval(heartbeat);
  heartbeat = window.setInterval(() => {
    if (toggle.checked && realGps) void api("POST", "/worker/location", myPos).catch(() => undefined);
  }, 8000);
}

/** Going online needs a real location: say exactly why there isn't one and how to allow it, with a retry. */
function locationSheet(fail: LocFail) {
  if (document.getElementById("locSheet")) return;
  const { el, close } = openSheet(
    `<div class="loc-help">${locationHelpHtml(fail, "You need to share your location to go online, so customers near you can reach you.")}
    <button class="btn btn-primary btn-lg" id="locRetry">Try again</button>
    <button class="btn btn-secondary btn-lg" id="locClose" style="margin-top:10px">Not now</button></div>`,
  );
  el.parentElement!.id = "locSheet";
  el.querySelector("#locClose")!.addEventListener("click", close);
  el.querySelector("#locRetry")!.addEventListener("click", () => {
    close();
    toggle.checked = true;
    toggle.dispatchEvent(new Event("change"));
  });
}

/* --------------------------------------------------- navigation + voice */

let nav: NavSession | null = null;
let navJobId = "";
let banner: HTMLElement | null = null;
let bannerIcon = "";
let rerouting = false;

const TURN_ROTATION: Record<string, number> = { left: -90, right: 90, "slight left": -45, "slight right": 45, "sharp left": -135, "sharp right": 135, uturn: 180, straight: 0 };
const latlngs = (pts: LatLng[]): L.LatLngExpression[] => pts.map((p) => [p.lat, p.lng]);
const spokenMoney = (n: number) => {
  const k = Math.floor(n);
  const ng = Math.round((n - k) * 100);
  return `${k} kwacha${ng ? ` ${ng} ngwee` : ""}`;
};

function ensureBanner(): HTMLElement {
  if (banner) return banner;
  banner = document.createElement("div");
  banner.className = "nav-banner";
  banner.setAttribute("aria-live", "polite");
  banner.innerHTML = `<div class="nav-turn"></div><div class="grow"><div class="nav-dist"></div><div class="nav-road"></div></div>`;
  document.querySelector(".app")!.appendChild(banner);
  return banner;
}

function paintBanner(s: NavState | null) {
  const b = ensureBanner();
  const next = s?.next;
  if (!next) return;
  const key = `${next.type}:${next.modifier ?? ""}`;
  if (key !== bannerIcon) {
    bannerIcon = key;
    const glyph = next.type === "arrive" ? icon("flag") : next.type === "roundabout" || next.type === "rotary" ? icon("rotate-cw") : icon("arrow-up");
    const rot = next.type === "arrive" || next.type === "roundabout" || next.type === "rotary" ? 0 : (TURN_ROTATION[next.modifier ?? "straight"] ?? 0);
    b.querySelector(".nav-turn")!.innerHTML = glyph;
    (b.querySelector(".nav-turn .i") as SVGElement).style.transform = `rotate(${rot}deg)`;
  }
  const d = next.distance;
  b.querySelector(".nav-dist")!.textContent = d >= 1000 ? `${(d / 1000).toFixed(1)} km` : `${Math.max(10, Math.round(d / 10) * 10)} m`;
  b.querySelector(".nav-road")!.textContent = next.text;
}

/** Called whenever the technician's real GPS position changes. */
function onPosition() {
  if (!nav) return;
  const s = nav.update(myPos);
  paintBanner(s);
  line?.setLatLngs(latlngs(nav.remainingPath(myPos)));
  keepInView(map, myPos, document.getElementById("sheet")?.offsetHeight ?? 0);
}

async function startNavigation(job: JobView) {
  if (navJobId === job.id) return;
  navJobId = job.id;
  bannerIcon = "";
  const route = await fetchRoute(myPos, job.location);
  if (navJobId !== job.id) return;
  if (route) {
    nav = new NavSession(route, (t, urgent) => void say(t, { interrupt: urgent }), () => void reroute(job));
    me.moveTo(myPos, 400);
    ensureBanner().classList.add("show");
    line?.setLatLngs(latlngs(nav.remainingPath(myPos)));
    fit(map, [myPos, job.location]);
    fitted = true;
    onPosition();
    void say(`${nav.departText}.`);
  } else {
    void say("I couldn't load road directions. Follow the line on the map.");
  }
}

async function reroute(job: JobView) {
  if (rerouting || navJobId !== job.id) return;
  rerouting = true;
  void say("Recalculating.", { interrupt: true });
  const route = await fetchRoute(myPos, job.location);
  rerouting = false;
  if (!route || navJobId !== job.id) return;
  nav = new NavSession(route, (t, urgent) => void say(t, { interrupt: urgent }), () => void reroute(job));
  bannerIcon = "";
  onPosition();
  void say(`${nav.departText}.`);
}

function stopNavigation(opts: { keepVoice?: boolean } = {}) {
  nav = null;
  navJobId = "";
  rerouting = false;
  banner?.classList.remove("show");
  if (!opts.keepVoice) stopVoice();
}

const voicePill = document.getElementById("voicePill") as HTMLButtonElement;
function paintVoice() {
  const on = voiceEnabled() && !voiceBlocked();
  voicePill.innerHTML = icon(on ? "volume-2" : "volume-x");
  voicePill.setAttribute("aria-pressed", String(on));
  voicePill.title = on ? "Voice guidance on" : "Voice guidance off";
  voicePill.hidden = !voiceSupported;
}
voicePill.addEventListener("click", () => {
  if (voiceEnabled() && voiceBlocked()) {
    primeVoice();
    void say("Voice guidance on.");
  } else if (voiceEnabled()) {
    setVoiceEnabled(false);
    toast("Voice guidance off");
  } else {
    setVoiceEnabled(true);
    void say("Voice guidance on.");
  }
});
onVoiceChange(paintVoice);
paintVoice();

/* -------------------------------------------------------------- top bar */

function paintTop() {
  const w = state.worker;
  const verified = w?.verification_status === "verified";
  const busy = !!state.active_job;
  const online = !!w?.is_available;
  toggle.checked = online;
  toggle.disabled = !verified || busy;
  $("#onlinePill").classList.toggle("on", online);
  $("#onlineLabel").textContent = online ? "Online" : "Offline";
  const walletHtml = `${icon("wallet")}<span>${money(w ? w.wallet_balance : 0)}</span>`;
  if (walletPill.dataset.html !== walletHtml) {
    walletPill.dataset.html = walletHtml;
    walletPill.innerHTML = walletHtml;
  }
  walletPill.style.color = w && w.wallet_balance < 0 ? "var(--red)" : "";
  if (w?.docs.some((d) => d.type === "profilePhoto") && !menuBtn.dataset.photo) {
    menuBtn.dataset.photo = user.id;
    hydratePhotos(menuBtn.parentElement as HTMLElement);
  }
}

toggle.addEventListener("change", async () => {
  const want = toggle.checked;
  toggle.disabled = true;
  try {
    if (want) {
      $("#onlineLabel").textContent = "Locating";
      const g = await getPosition();
      if (!g.ok) {
        toggle.checked = false;
        $("#onlineLabel").textContent = "Offline";
        return locationSheet(g.fail);
      }
      gotFix(g.pos);
      centerOn(map, myPos);
      watchGps();
    }
    await api("POST", "/worker/availability", { online: want, location: myPos });
    toast(want ? "You're online. Jobs will appear here." : "You're offline", want ? "success" : "info");
    await refresh();
  } catch (e) {
    toast((e as Error).message, "error");
    toggle.checked = !want;
  } finally {
    toggle.disabled = false;
    $("#onlineLabel").textContent = toggle.checked ? "Online" : "Offline";
  }
});
walletPill.addEventListener("click", () => {
  if (state.worker?.verification_status !== "verified") return;
  tab = "earnings";
  renderKey = "";
  paintView();
});

/* ---------------------------------------------------------------- views */

function paintView() {
  const w = state.worker;
  const job = state.active_job;
  let key: string;
  if (!w) key = "apply";
  else if (w.verification_status !== "verified") key = `ver:${w.verification_status}`;
  else if (job) key = `job:${job.id}:${job.status}`;
  else if (lastJobId && lastStatus !== "done") key = `receipt:${lastJobId}`;
  else key = `tab:${tab}:${w.is_available}`;

  if (key !== renderKey) {
    if (job && (job.status === "accepted" || job.status === "arrived") && renderKey === `job:${job.id}:negotiating`) {
      // Whoever said yes last, the technician is now on their way and navigation starts. Within 60 m of the customer there
      // is nothing to navigate: they have already arrived, and should be told why the screen skipped ahead.
      const price = job.agreed_price ?? job.quoted_price;
      const here = job.status === "arrived";
      toast(here ? `Price agreed: ${money(price)}. You're already at the customer's location.` : `Price agreed: ${money(price)}. Head over to the customer.`, "success");
      void say(here ? `Price agreed, ${spokenMoney(price)}. You have arrived at your destination.` : `Price agreed, ${spokenMoney(price)}.`);
    }
    renderKey = key;
    lastNego = "";
    if (!w) return viewApply();
    if (w.verification_status === "pending") return viewPending(w);
    if (w.verification_status === "rejected") return viewRejected(w);
    if (job) return viewJob(job);
    if (key.startsWith("receipt")) return void viewEnded();
    if (tab === "earnings") return void viewEarnings();
    if (tab === "profile") return viewProfile(w);
    return viewWork(w);
  }
  liveUpdate();
}

function tabs() {
  const t = (id: typeof tab, label: string) => `<button data-t="${id}" class="${tab === id ? "on" : ""}">${label}</button>`;
  return `<div class="tabs" role="tablist">${t("work", "Work")}${t("earnings", "Earnings")}${t("profile", "Profile")}</div>`;
}

function bindTabs() {
  sheet.querySelectorAll<HTMLButtonElement>(".tabs button").forEach((b) =>
    b.addEventListener("click", () => {
      tab = b.dataset.t as typeof tab;
      renderKey = "";
      paintView();
    }),
  );
}

function viewApply() {
  render(`<div class="center">${badge("shield")}<h2>Welcome, ${esc(user.full_name.split(" ")[0] || "technician")}</h2>
    <p class="sub">Verify your identity and skills once, then start earning. It takes about 5 minutes.</p></div>
    <div class="box line step-list">
      <div class="doc-row"><span>Personal and trade details</span></div>
      <div class="doc-row"><span>NRC, certificate and proof of address</span></div>
      <div class="doc-row"><span>Get verified and go online</span></div></div>
    <a class="btn btn-primary btn-lg mt" href="onboarding.html">Start verification</a>`);
}

function viewPending(w: ClientWorker) {
  const chip = (s: string) => (s === "approved" ? `<span class="chip green">${icon("check")} Approved</span>` : s === "rejected" ? `<span class="chip red">Rejected</span>` : `<span class="chip amber">In review</span>`);
  render(`<div class="center"><div class="spinner"></div><h2>Verifying your documents</h2>
    <p class="sub">Our team usually reviews within 24 hours. Your account unlocks as soon as you're approved.</p></div>
    <div class="box line">${w.docs.map((d) => `<div class="doc-row"><span>${esc(d.label)}</span>${chip(d.review_status)}</div>`).join("")}</div>`);
}

function viewRejected(w: ClientWorker) {
  render(`<div class="center">${badge("alert", "red")}<h2>Verification not approved</h2>
    <p class="sub">${esc(w.rejection_reason || "Some documents could not be verified.")}</p>
    <a class="btn btn-primary btn-lg" href="onboarding.html">Update and resubmit</a></div>`);
}

function viewWork(w: ClientWorker) {
  const t = state.today;
  render(`${tabs()}
    ${
      w.is_available
        ? `<div class="center"><div class="radar"><i></i><i></i><i></i><b>${icon("radio")}</b></div><h2>You're online</h2>
           <p class="sub">Waiting for jobs${w.skill_ids.length > 1 ? " in your trades" : ""} near you.</p></div>`
        : `<div class="center">${badge("radio")}<h2>You're offline</h2>
           <p class="sub">Go online to start receiving job offers.</p>
           <button class="btn btn-primary btn-lg" id="goOnline">Go online</button></div>`
    }
    <div class="stats">
      <div class="stat"><b>${money(t.earnings)}</b><span>Today</span></div>
      <div class="stat"><b>${t.jobs}</b><span>Jobs today</span></div>
      <div class="stat"><b>${w.average_rating ? w.average_rating.toFixed(1) : "New"}</b><span>Rating</span></div>
    </div>
`);
  bindTabs();
  document.getElementById("goOnline")?.addEventListener("click", () => {
    toggle.checked = true;
    toggle.dispatchEvent(new Event("change"));
  });
}

async function viewEarnings() {
  render(`${tabs()}<div class="center"><div class="spinner"></div></div>`);
  bindTabs();
  try {
    const wl = await api<WalletSummary>("GET", "/worker/wallet");
    if (renderKey !== `tab:earnings:${state.worker?.is_available}`) return;
    render(`${tabs()}
      <div class="center"><div class="label">Wallet balance</div>
        <div class="balance" id="walletBal" style="margin-top:6px">${money(0)}</div>
        <p class="small muted" style="margin:6px 0 14px">Held by QuickFix until you withdraw it.</p>
        <button class="btn btn-primary btn-lg" id="withdraw" ${wl.balance < 10 ? "disabled" : ""}>Withdraw</button></div>
      <div class="stats">
        <div class="stat"><b>${money(wl.total_earned)}</b><span>Total earned</span></div>
        <div class="stat"><b>${money(wl.total_commission)}</b><span>Commission</span></div>
        <div class="stat"><b>${money(wl.total_withdrawn)}</b><span>Withdrawn</span></div>
      </div>
      <div class="label" style="margin-bottom:2px">Transactions</div>
      ${
        wl.transactions.length
          ? wl.transactions
              .map(
                (t) => `<div class="tx"><div class="grow"><div class="strong">${t.type === "earning" ? "Job earning" : "Withdrawal"}</div>
                <div class="small faint">${esc(t.description)}<br>${new Date(t.created_at).toLocaleString()}</div></div>
                <div style="text-align:right"><div class="amt ${t.amount >= 0 ? "pos" : "neg"}">${t.amount >= 0 ? "+" : "-"}${money(Math.abs(t.amount))}</div>
                <div class="small faint num">Bal ${money(t.balance_after)}</div></div></div>`,
              )
              .join("")
          : `<p class="small faint center mt">No transactions yet. Complete your first job.</p>`
      }`);
    bindTabs();
    countUp($("#walletBal"), wl.balance);
    document.getElementById("withdraw")?.addEventListener("click", () => openWithdraw(wl.balance));
  } catch (e) {
    toast((e as Error).message, "error");
  }
}

/** Simulated payout to mobile money: the wallet is debited, no real money moves yet. */
function openWithdraw(balance: number) {
  moneySheet({
    title: "Withdraw",
    sub: `Available <b class="num">${money(balance)}</b>. Minimum K10.`,
    cta: "Withdraw",
    phone: user.phone,
    amount: balance,
    max: balance,
    onSubmit: async (amount, provider, phone) => {
      const r = await api<{ reference: string }>("POST", "/worker/withdraw", { amount, provider, phone });
      return `${money(amount)} sent to ${provider} (${r.reference}, simulated)`;
    },
    onDone: async () => {
      await refresh();
      renderKey = "";
      paintView();
    },
  });
}

function viewProfile(w: ClientWorker) {
  const hasPhoto = w.docs.some((d) => d.type === "profilePhoto");
  render(`${tabs()}
    <div class="row"><label class="photo-edit" for="photoIn" title="Change profile photo"><div class="avatar-lg"${hasPhoto ? ` data-photo="${esc(user.id)}"` : ""}>${esc((user.full_name || "?").slice(0, 2).toUpperCase())}</div><i>+</i></label>
      <input id="photoIn" type="file" accept="image/*" hidden>
      <div class="grow"><h2>${esc(state.user.full_name)}</h2><div class="small muted">${esc(state.user.phone)}</div></div>
      <span class="chip green">${icon("check")} Verified</span></div>
    <p class="small faint" style="margin-top:6px">This photo is what customers see when you accept a job. Tap it to change.</p>
    <div class="stats">
      <div class="stat"><b>${w.average_rating ? w.average_rating.toFixed(1) : "-"}</b><span>Rating</span></div>
      <div class="stat"><b>${w.total_jobs_completed}</b><span>Jobs done</span></div>
      <div class="stat"><b>${w.years_experience} yr</b><span>Experience</span></div>
    </div>
    <div class="box"><div class="label">Trades</div><div class="strong" style="margin-top:2px;text-transform:capitalize">${w.skill_ids.map(esc).join(", ")}</div>
      <div class="label mt-s">Base area</div><div class="strong" style="margin-top:2px">${esc(w.base_district)}</div></div>
    <button class="btn btn-secondary mt" id="out">${icon("log-out")} Sign out</button>`);
  bindTabs();
  $("#out").addEventListener("click", () => confirmSignOut(user.full_name));
  $<HTMLInputElement>("#photoIn").addEventListener("change", async (e) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    try {
      await api("POST", "/worker/photo", { dataUrl: await photoToDataUrl(file) });
      forgetPhoto(user.id);
      menuBtn.dataset.photo = "";
      menuBtn.dataset.done = "";
      toast("Profile photo updated", "success");
      await refresh();
      renderKey = "";
      paintView();
    } catch (ex) {
      toast((ex as Error).message, "error");
    }
  });
}

/* active job */

const navLink = (l: LatLng) => `https://www.google.com/maps/dir/?api=1&destination=${l.lat},${l.lng}`;

function viewJob(job: JobView) {
  const cur = job.agreed_price ?? job.quoted_price;
  const earn = cur * (1 - job.commission_rate);
  const cust = job.customer;
  const first = cust?.name.split(" ")[0] || "the customer";
  const head = `<div class="tech"><span class="tile-ic sk-${job.skill.id}">${icon(job.skill.icon)}</span>
    <div class="grow"><div class="strong">${esc(cust?.name || "Customer")}</div>
    <div class="small muted">${esc(job.skill.name)} · ${esc(job.address)}</div></div>
    <div class="tech-actions">${chatButton()}</div></div>
    <p class="small mt-s" style="color:var(--ink-2)">${esc(job.description)}</p>`;
  const price = `<div class="box line row between mt"><div><div class="label">Agreed price (locked)</div><div class="strong num" style="font-size:1.35rem">${money(cur)}</div></div>
      <div style="text-align:right"><div class="label">You earn</div><div class="strong num" style="color:var(--green)">${money(earn)}</div></div></div>`;

  if (job.status === "negotiating") {
    render(`<div class="stagger">${head}
      <button class="btn btn-secondary mt" data-chat type="button">${icon("message")} Chat with ${esc(first)} about the problem</button>
      <div class="nego" id="nego"></div>
      <button class="link-btn block mt" id="release">Can't agree? Let this job go</button></div>`);
    $("#release").addEventListener("click", () => confirmRelease(job));
  } else if (job.status === "accepted") {
    render(`${head}
      <div class="eta-line"><div class="eta-big" id="eta">-</div><div class="small" id="dist"></div></div>${price}
      <a href="${navLink(job.location)}" target="_blank" rel="noopener" class="btn btn-secondary btn-lg mt">Open in Maps</a>
      <button class="btn btn-primary btn-lg mt-s" id="arrived">I've arrived</button>`);
    $("#arrived").addEventListener("click", () => action(job, "arrived"));
  } else if (job.status === "arrived") {
    render(`${head}${price}
      <button class="btn btn-green btn-lg mt" id="start">Start job</button>`);
    $("#start").addEventListener("click", () => action(job, "start"));
  } else if (job.status === "in_progress") {
    render(`${head}<div class="box line mt center"><div class="label">Job in progress</div><div class="eta-big mt-s" id="timer">00:00</div></div>${price}
      <button class="btn btn-green btn-lg mt" id="complete">Complete job</button>`);
    const t0 = Date.now();
    const tick = () => {
      const el = document.getElementById("timer");
      if (!el) return;
      const s = Math.floor((Date.now() - t0) / 1000);
      el.textContent = `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
      setTimeout(tick, 1000);
    };
    tick();
    $("#complete").addEventListener("click", () => action(job, "complete"));
  } else if (job.status === "completed") {
    render(`${head}<div class="center mt"><div class="spinner"></div><h2>Waiting for payment</h2>
      <p class="sub">${esc(first)} is paying <span class="num">${money(job.final_price ?? job.quoted_price)}</span>.</p></div>`);
  }
  paintNego(job);
  chatSync(job, cust?.name || "Customer");
  syncJobMap(job);
}

/** The price discussion. Redrawn only when a proposal changes, so a half-typed price isn't wiped by the poll. */
function paintNego(job: JobView) {
  const el = document.getElementById("nego");
  if (!el || job.status !== "negotiating") return;
  const k = negoKey(job);
  if (k === lastNego) return;
  lastNego = k;
  const first = job.customer?.name.split(" ")[0] || "The customer";
  el.innerHTML = negoHtml(job, "worker", first);
  bindNego(el, job, (nj) => {
    // An agreed price starts the trip at once, so the view may need to switch to navigation, not just redraw the panel.
    state.active_job = nj;
    lastNego = "";
    paintView();
  });
}

function confirmRelease(job: JobView) {
  const { el, close } = openSheet(
    `<div class="so-ic">${icon("x")}</div><h2>Let this job go?</h2>
    <p class="small muted" style="margin:4px 0 18px">${esc(job.customer?.name.split(" ")[0] || "The customer")} will be offered to other technicians. You won't see this job again.</p>
    <button class="btn btn-danger btn-lg" id="rlYes">Let it go</button>
    <button class="btn btn-secondary btn-lg" id="rlNo" style="margin-top:10px">Keep talking</button>`,
    "signout",
  );
  el.querySelector("#rlNo")!.addEventListener("click", close);
  el.querySelector("#rlYes")!.addEventListener("click", async () => {
    close();
    await action(job, "release");
  });
}

async function action(job: JobView, verb: "arrived" | "start" | "complete" | "release", body: object = {}) {
  try {
    await api("POST", `/worker/jobs/${job.id}/${verb}`, body);
    await refresh();
  } catch (e) {
    toast((e as Error).message, "error");
  }
}

function syncJobMap(job: JobView) {
  if (!custPin) {
    custPin = new GlideMarker(map, job.location, "customer");
    line = routeLine(map, myPos, job.location);
    startDist = Math.max(haversineKm(myPos, job.location) * 1.3, 0.1);
  }
  if (!fitted) {
    fit(map, [myPos, job.location]);
    fitted = true;
  }
  if (job.status === "accepted") void startNavigation(job);
  else stopNavigation({ keepVoice: true });
}

function liveUpdate() {
  const job = state.active_job;
  if (!job) return;
  chatSync(job, job.customer?.name || "Customer");
  paintNego(job);
  if (!nav) line?.setLatLngs([[myPos.lat, myPos.lng], [job.location.lat, job.location.lng]]);
  if (job.status === "accepted" && job.worker) {
    const eta = document.getElementById("eta");
    if (eta) eta.textContent = `${fmtEta(job.worker.eta_sec || 0)} away`;
    const d = document.getElementById("dist");
    if (d) d.textContent = `${fmtDist(job.worker.distance_km || 0)} away`;
  }
}

function clearJobMap() {
  chatReset();
  custPin?.remove();
  custPin = null;
  line?.remove();
  line = null;
  fitted = false;
  stopNavigation();
}

function backToWork() {
  lastStatus = "done";
  renderKey = "";
  paintView();
}

/** The job is no longer active: show the receipt, or why it ended. Always ends on a screen with a way out. */
async function viewEnded() {
  render(`<div class="center"><div class="spinner"></div></div>`);
  try {
    const { job } = await api<{ job: JobView }>("GET", `/jobs/${lastJobId}`);
    const p = job.payment;
    if (job.status === "paid" && p) {
      render(`<div class="center">${badge("check", "green")}<h2>Job paid</h2>
        <p class="sub">${esc(job.customer?.name || "Customer")} · Paid through QuickFix</p></div>
        <div class="earn"><div class="small muted">Added to your wallet</div>
          <div class="big">+${money(p.worker_payout_amount)}</div></div>
        <div class="split">
          <div class="row between"><span class="muted">Agreed price</span><span class="num">${money(p.total_amount)}</span></div>
          <div class="row between"><span class="muted">QuickFix commission (${Math.round(job.commission_rate * 100)}%)</span><span class="num">-${money(p.commission_amount)}</span></div>
          <div class="row between strong"><span>Your earnings</span><span class="num">${money(p.worker_payout_amount)}</span></div>
        </div>
        <button class="btn btn-primary btn-lg mt" id="next">Back to work</button>`);
      void say(`Job paid. ${spokenMoney(p.worker_payout_amount)} has been added to your wallet.`);
      $("#next").addEventListener("click", backToWork);
    } else if (job.status === "cancelled") {
      render(`<div class="center">${badge("x", "red")}<h2>Job cancelled</h2>
        <p class="sub">${esc(job.customer?.name.split(" ")[0] || "The customer")} cancelled this request.${job.cancel_reason ? ` ${esc(job.cancel_reason)}` : ""} You're free to take another job.</p>
        <button class="btn btn-primary btn-lg" id="next">Back to work</button></div>`);
      void say("The customer cancelled this job.", { interrupt: true });
      $("#next").addEventListener("click", backToWork);
    } else {
      backToWork();
      if (job.status === "searching") toast("You let that job go. It's been offered to other technicians.");
    }
  } catch {
    backToWork();
  }
}

/* -------------------------------------------------------------- offers */

function showOffer(o: OfferView) {
  if (offerShown === o.job_id) return;
  offerShown = o.job_id;
  beep();
  const ov = document.createElement("div");
  ov.className = "overlay";
  ov.id = "offerOverlay";
  const CIRC = 2 * Math.PI * 24;
  ov.innerHTML = `<div class="offer">
    <div class="row between"><div class="row"><span class="tile-ic sk-${o.skill.id}">${icon(o.skill.icon)}</span>
      <div><div class="strong" style="font-size:1.08rem">New ${esc(o.skill.name.toLowerCase())} job</div><div class="small muted">from ${esc(o.customer_first_name)}</div></div></div>
      <div class="ring"><svg width="56" height="56"><circle class="bg" cx="28" cy="28" r="24"/><circle class="fg" id="ringFg" cx="28" cy="28" r="24" stroke-dasharray="${CIRC}" stroke-dashoffset="0"/></svg><b id="ringNum">20</b></div></div>
    <div class="box mt small"><span class="muted">Problem:</span> ${esc(o.description)}</div>
    <div class="row between mt small"><span class="row" style="gap:6px">${icon("pin")} ${esc(o.address)}</span><span class="strong num">${fmtDist(o.distance_km)} · ${fmtEta(o.eta_sec)}</span></div>
    <div class="earn mt"><div class="small muted">You earn at least, after ${Math.round(o.commission_rate * 100)}% commission</div>
      <div class="big">${money(o.net_earnings)}</div><div class="small muted">Starting price ${money(o.price)}. You agree the final price with the customer first.</div></div>
    <div class="row mt"><button class="btn btn-secondary btn-lg" id="decline" style="width:38%">Decline</button>
      <button class="btn btn-green btn-lg" id="accept" style="width:62%">Accept job</button></div></div>`;
  document.body.appendChild(ov);

  const total = Math.max(1, o.expires_at - (Date.now() + clockOffset));
  const close = () => {
    clearInterval(offerTimer);
    ov.remove();
  };
  offerTimer = window.setInterval(() => {
    const left = o.expires_at - (Date.now() + clockOffset);
    if (left <= 0) {
      close();
      toast("Offer expired");
      return;
    }
    $("#ringNum", ov).textContent = String(Math.ceil(left / 1000));
    $("#ringFg", ov).setAttribute("stroke-dashoffset", String(CIRC * (1 - left / total)));
  }, 250);
  $("#decline", ov).addEventListener("click", async () => {
    close();
    await api("POST", `/worker/jobs/${o.job_id}/decline`, {}).catch(() => undefined);
  });
  $("#accept", ov).addEventListener("click", async () => {
    primeVoice();
    ($("#accept", ov) as HTMLButtonElement).disabled = true;
    try {
      // Without a real fix yet, the server uses the last position this phone reported.
      await api("POST", `/worker/jobs/${o.job_id}/accept`, realGps ? { location: myPos } : {});
      void say("Welcome to Quick Fix.", { interrupt: true });
      void say(`Job accepted. ${o.skill.name.toLowerCase()} for ${o.customer_first_name}, ${speakDistance(o.distance_km * 1000)} away. Talk to them about the problem and agree a price before you head over.`);
      close();
      toast("Job accepted. Discuss the problem and agree a price.", "success");
      await refresh();
    } catch (e) {
      close();
      toast((e as Error).message, "error");
    }
  });
}

/* --------------------------------------------------------------- loop */

async function refresh() {
  const prev = state?.worker?.verification_status;
  const prevJobStatus = state?.active_job?.status;
  state = await api<State>("GET", "/worker/state");
  if (prevJobStatus === "accepted" && state.active_job?.status === "arrived") {
    void say("You have arrived at your destination.", { interrupt: true });
  }
  clockOffset = state.now - Date.now();
  if (prev === "pending" && state.worker?.verification_status === "verified") {
    toast("You're verified. Go online to start earning.", "success");
    beep();
  }
  if (state.active_job) {
    lastJobId = state.active_job.id;
    lastStatus = "active";
  } else if (lastStatus === "active") {
    lastStatus = "receipt";
    clearJobMap();
  }
  paintTop();
  if (state.offer && !state.active_job) showOffer(state.offer);
  else if (!state.offer) {
    const ov = document.getElementById("offerOverlay");
    if (ov) {
      // Someone else took it (or it was cancelled) while this technician was looking at it.
      clearInterval(offerTimer);
      ov.remove();
      if (!state.active_job) toast("That job was taken by another technician", "info");
    }
    offerShown = "";
  }
  paintView();
  if (!centered && !state.active_job) {
    centered = true;
    centerOn(map, myPos);
  }
}

async function boot() {
  map = makeMap($("#map"), myPos);
  me = new GlideMarker(map, myPos, "worker");
  watchIdle(() => !!state?.worker?.is_available || !!state?.active_job, () => user.full_name);
  startHeartbeat();
  poll(refresh, 3000);
  // The position is found in the background, so jobs and offers load straight away even if the GPS is slow.
  watchGps();
  onLocationAllowed(() => void getPosition().then((g) => g.ok && gotFix(g.pos)));
  const g = await getPosition();
  if (g.ok) return gotFix(g.pos);
  // Online from before, but the phone isn't sharing its location now: say so once the state has loaded.
  const fail = g.fail;
  const nudge = () => (state ? state.worker?.is_available && !realGps && locationSheet(fail) : setTimeout(nudge, 500));
  nudge();
}

boot().catch((e) => {
  if ((e as Error).message !== "redirecting") toast((e as Error).message, "error");
});
