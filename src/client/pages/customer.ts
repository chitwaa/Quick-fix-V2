import type { CustomerProfile, JobView, LatLng, Skill } from "../../../shared/types";
import { $, api, confirmSignOut, countUp, esc, fmtDist, fmtEta, haversineKm, icon, money, moneySheet, openSheet, poll, requireRole, reverseGeocode, setSheet, toast, watchIdle } from "../lib";
import { getPosition, locationHelpHtml, onLocationAllowed, watchDevicePosition, type LocFail } from "../locate";
import { centerOn, fit, GlideMarker, makeMap, routeLine, type PinKind } from "../map";
import { chatButton, chatReset, chatSync } from "../chat";
import { bindNego, negoHtml, negoKey } from "../nego";

interface Config {
  commission_rate: number;
  skills: Skill[];
}

interface NearbyTech {
  id: string;
  lat: number;
  lng: number;
  in_range: boolean;
}

const user = requireRole("customer");
const sheet = $("#sheet");
const menuBtn = $("#menuBtn");
menuBtn.textContent = (user.full_name || "?")[0].toUpperCase();
menuBtn.addEventListener("click", () => {
  // The avatar opens the profile; mid-job there is no profile tab, so go straight to sign-out.
  if (view === "home" || view === "compose" || view === "profile") void showProfile();
  else confirmSignOut(user.full_name);
});

let config: Config;
let map: L.Map;
let pin: GlideMarker | null = null;
let workerMarker: GlideMarker | null = null;
let line: L.Polyline | null = null;
/** The device's real location. Customers can't move it: the technician comes to where the phone is. */
let here: LatLng = { lat: -15.4167, lng: 28.2833 };
let located = false;
/** Still waiting for the first answer about the device's location. */
let locating = true;
/** Why the location couldn't be had, for the help screen. */
let locFail: LocFail = "unavailable";
let address = "Locating you";
let skill: Skill | null = null;
let job: JobView | null = null;
let renderKey = "";
let lastNego = "";
/** Balance available to agree a price with (balance less money set aside for jobs). */
let avail = 0;
let lastStatus = "";
let stopPoll: (() => void) | null = null;
let stopNearby: (() => void) | null = null;
let fitted = false;
let view: "home" | "compose" | "job" | "profile" = "home";
const techMarkers = new Map<string, { m: GlideMarker; kind: PinKind }>();

const render = (html: string) => setSheet(sheet, html);

/* ------------------------------------------------------------ location */

function setAddress(text: string) {
  address = text;
  document.querySelectorAll("#addr").forEach((el) => (el.textContent = text));
}

async function relocate(p: LatLng) {
  setAddress("Finding address");
  setAddress(await reverseGeocode(p));
}

function ensurePin(p: LatLng) {
  if (!pin) pin = new GlideMarker(map, p, "customer", false);
  else pin.moveTo(p, 600);
}

let lastGeocoded: LatLng | null = null;

/** The first position after none: pin it, centre on it, name it, and swap the help screen for the booking screen. */
function gotLocation(p: LatLng) {
  here = p;
  const first = !located;
  located = true;
  locating = false;
  if (view === "job") return; // the job keeps the spot it was requested from
  ensurePin(p);
  if (first) centerOn(map, p);
  if (!lastGeocoded || haversineKm(p, lastGeocoded) * 1000 > 40) {
    lastGeocoded = p;
    void relocate(p);
  }
  if (first && view === "home") void showHome();
}

/** Asks the device for its position. Without it nothing can be requested, so the home screen explains why. */
async function acquireLocation(): Promise<boolean> {
  const g = await getPosition();
  locating = false;
  if (!g.ok) {
    locFail = g.fail;
    return located; // the watch may have found it meanwhile
  }
  if (g.stale) toast("Using your last known location until your phone gets a fresh fix.");
  gotLocation(g.pos);
  return true;
}

let following = false;
function followDevice() {
  if (following) return;
  following = true;
  watchDevicePosition(gotLocation);
}

/* ------------------------------------------------- technicians on the map */

function clearTechs() {
  techMarkers.forEach(({ m }) => m.remove());
  techMarkers.clear();
}

function paintTechs(list: NearbyTech[]) {
  const seen = new Set<string>();
  for (const t of list) {
    seen.add(t.id);
    const kind: PinKind = t.in_range ? "tech" : "techfar";
    const cur = techMarkers.get(t.id);
    if (cur && cur.kind === kind) cur.m.moveTo(t, 1500);
    else {
      cur?.m.remove();
      techMarkers.set(t.id, { m: new GlideMarker(map, t, kind), kind });
    }
  }
  for (const [id, { m }] of techMarkers) {
    if (!seen.has(id)) {
      m.remove();
      techMarkers.delete(id);
    }
  }
}

function onlineText(count: number, forSkill?: Skill | null) {
  const what = forSkill ? `${forSkill.name.toLowerCase()}${count === 1 ? "" : "s"}` : `technician${count === 1 ? "" : "s"}`;
  return count ? `<span class="live-dot"></span>${count} ${what} online near you` : `No ${forSkill ? forSkill.name.toLowerCase() + "s" : "technicians"} online right now`;
}

/** Shows the online, free technicians on the map and keeps the "N online" line fresh. */
function startNearby() {
  stopNearby?.();
  if (!located) return;
  stopNearby = poll(async () => {
    if (!located) return;
    const s = view === "compose" || view === "job" ? skill : null;
    const r = await api<{ count: number; technicians: NearbyTech[] }>("GET", `/nearby?lat=${here.lat}&lng=${here.lng}${s ? `&skill_id=${s.id}` : ""}`);
    paintTechs(r.technicians);
    const el = document.getElementById("onlineNow");
    if (el) el.innerHTML = onlineText(r.count, s);
  }, 5000);
}

function stopTechs() {
  stopNearby?.();
  stopNearby = null;
  clearTechs();
}

/* ------------------------------------------------------------ helpers */

const tabsHtml = (active: "book" | "profile") =>
  `<div class="tabs" role="tablist"><button data-t="book" class="${active === "book" ? "on" : ""}">Book</button><button data-t="profile" class="${active === "profile" ? "on" : ""}">Profile</button></div>`;

function bindTabs() {
  sheet.querySelectorAll<HTMLButtonElement>(".tabs button").forEach((b) =>
    b.addEventListener("click", () => (b.dataset.t === "profile" ? void showProfile() : void showHome())),
  );
}

const badge = (name: string, tone = "") => `<div class="icon-badge ${tone}">${icon(name)}</div>`;

/* -------------------------------------------------------------- views */

async function showHome() {
  view = "home";
  job = null;
  skill = null;
  renderKey = "";
  fitted = false;
  stopPoll?.();
  stopPoll = null;
  clearTracking();
  chatReset();

  if (!located && locating) {
    render(`${tabsHtml("book")}<div class="center"><div class="spinner"></div><h2>Finding your location</h2>
      <p class="sub">If your phone asks, tap <b>Allow</b> so technicians know where to come.</p></div>`);
    bindTabs();
    return;
  }

  if (!located) {
    render(`${tabsHtml("book")}<div class="stagger loc-help">${locationHelpHtml(locFail, "QuickFix needs your location to find technicians near you and tell them where to come.")}
      <button class="btn btn-primary btn-lg" id="retryLoc">Try again</button>
      <button class="link-btn block mt-s" id="reloadLoc" type="button">Reload the page</button></div>`);
    bindTabs();
    $("#reloadLoc").addEventListener("click", () => location.reload());
    $("#retryLoc").addEventListener("click", async () => {
      const btn = $<HTMLButtonElement>("#retryLoc");
      btn.disabled = true;
      btn.innerHTML = `<span class="mini-spin"></span> Looking for you`;
      if (await acquireLocation()) return void showHome();
      if (view !== "home" || located) return;
      void showHome(); // the reason may have changed (e.g. blocked -> no signal), so redraw the steps
      toast(locFail === "denied" ? "Location is still blocked. Follow the steps, then tap Try again." : "Still no location. Follow the steps, then tap Try again.", "error");
    });
    return;
  }

  render(`${tabsHtml("book")}
    <div class="where">${icon("pin")}<div class="grow" style="min-width:0"><div class="small">Your location</div><div class="strong" id="addr">${esc(address)}</div></div></div>
    <div class="svc-strip" role="list">
      ${config.skills
        .map((s) => `<button class="svc" role="listitem" data-id="${s.id}" aria-label="${esc(s.name)}"><span class="ic sk-${s.id}">${icon(s.icon)}</span><span class="nm">${esc(s.name)}</span></button>`)
        .join("")}
    </div>
    <div class="online-now" id="onlineNow"></div>`);
  sheet.querySelectorAll<HTMLButtonElement>(".svc").forEach((b) =>
    b.addEventListener("click", () => showCompose(config.skills.find((s) => s.id === b.dataset.id)!)),
  );
  bindTabs();
  centerOn(map, here);
  startNearby();
}

/* ------------------------------------------------------------ profile */

async function showProfile() {
  view = "profile";
  renderKey = "";
  stopPoll?.();
  stopPoll = null;
  stopTechs();
  clearTracking();
  render(`${tabsHtml("profile")}<div class="center"><div class="spinner"></div></div>`);
  bindTabs();
  let p: CustomerProfile;
  try {
    p = await api<CustomerProfile>("GET", "/customer/profile");
  } catch (e) {
    toast((e as Error).message, "error");
    return;
  }
  if (view !== "profile") return;
  const initials = (p.user.full_name || "?").split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
  render(`${tabsHtml("profile")}<div class="stagger">
    <div class="row prof-head"><div class="avatar-lg">${esc(initials)}</div>
      <div class="grow"><h2>${esc(p.user.full_name)}</h2><div class="small muted">${esc(p.user.phone)}</div></div></div>
    <div class="wallet-card"><div class="lbl">QuickFix balance</div><div class="bal" id="bal">${money(0)}</div>${p.held ? `<div class="held">${money(p.held)} set aside for your current job</div>` : ""}
      <div class="wc-actions"><button class="solid" id="dep">Deposit</button><button id="wdr">Withdraw</button></div></div>
    <div class="stats">
      <div class="stat"><b>${p.trips}</b><span>Jobs</span></div>
      <div class="stat"><b>${money(p.spent)}</b><span>Spent</span></div>
      <div class="stat"><b>${new Date(p.joined).toLocaleDateString(undefined, { month: "short", year: "numeric" })}</b><span>Member since</span></div>
    </div>
    <div><div class="label" style="margin-bottom:2px">Activity</div>${
      p.transactions.length
        ? p.transactions
            .slice(0, 12)
            .map(
              (t) => `<div class="tx"><div class="grow"><div class="strong">${t.type === "deposit" ? "Deposit" : t.type === "withdrawal" ? "Withdrawal" : "Payment"}</div>
              <div class="small faint">${esc(t.description)}<br>${new Date(t.created_at).toLocaleString()}</div></div>
              <div style="text-align:right"><div class="amt ${t.amount >= 0 ? "pos" : "neg"}">${t.amount >= 0 ? "+" : "-"}${money(Math.abs(t.amount))}</div></div></div>`,
            )
            .join("")
        : `<p class="small faint mt-s">No activity yet. Deposit money to pay for jobs through QuickFix.</p>`
    }</div>
    <button class="btn btn-secondary" id="out">${icon("log-out")} Sign out</button></div>`);
  bindTabs();
  countUp($("#bal"), p.balance);
  $("#dep").addEventListener("click", () => deposit(() => void showProfile()));
  $("#wdr").addEventListener("click", () => {
    const free = Math.max(0, Math.round((p.balance - p.held) * 100) / 100);
    if (free < 10) return toast(p.held ? "Your balance is set aside for your current job" : "You need at least K10 to withdraw", "error");
    moneySheet({
      title: "Withdraw",
      sub: `Available <b class="num">${money(free)}</b>${p.held ? ` (${money(p.held)} is set aside for your job)` : ""}. Minimum K10.`,
      cta: "Withdraw",
      phone: user.phone,
      amount: free,
      max: free,
      onSubmit: async (amount, provider, phone) => {
        const r = await api<{ reference: string }>("POST", "/customer/withdraw", { amount, provider, phone });
        return `${money(amount)} sent to ${provider} (${r.reference}, simulated)`;
      },
      onDone: () => void showProfile(),
    });
  });
  $("#out").addEventListener("click", () => confirmSignOut(user.full_name));
}

async function refreshAvail() {
  try {
    const p = await api<CustomerProfile>("GET", "/customer/profile");
    avail = Math.max(0, Math.round((p.balance - p.held) * 100) / 100);
  } catch {
    /* keep the last known value; the server still enforces it */
  }
}

function deposit(onDone: () => void, amount?: number) {
  moneySheet({
    title: "Deposit",
    sub: "Add money to your QuickFix balance from mobile money. You pay for jobs from this balance.",
    cta: "Deposit",
    phone: user.phone,
    amount,
    chips: [50, 100, 200, 500],
    onSubmit: async (amt, provider, phone) => {
      const r = await api<{ reference: string }>("POST", "/customer/deposit", { amount: amt, provider, phone });
      return `${money(amt)} added from ${provider} (${r.reference}, simulated)`;
    },
    onDone,
  });
}

async function showCompose(s: Skill) {
  view = "compose";
  skill = s;
  render(`
    <div class="row">
      <button class="icon-btn" id="back" aria-label="Back" style="border:0;background:var(--surface-2);border-radius:50%;width:42px;height:42px">${icon("arrow-left")}</button>
      <div class="grow"><h2>${esc(s.name)}</h2><div class="small" id="onlineNow"></div></div>
      <div style="text-align:right"><div class="price-tag">${money(s.base_price)}</div><div class="small faint">starting price</div></div>
    </div>
    <div class="field mt"><textarea id="desc" rows="2" maxlength="300" aria-label="What's the problem?" placeholder="What's the problem? e.g. Gate hinge is broken"></textarea></div>
    <div class="where" style="padding-bottom:6px">${icon("pin")}<div class="strong" id="addr">${esc(address)}</div></div>
    <p class="small muted" style="margin:0 2px 10px">You and the technician discuss the job and agree the final price after they accept.</p>
    <button class="btn btn-primary btn-lg" id="go">Request ${esc(s.name.toLowerCase())}</button>`);
  centerOn(map, here, map.getZoom());
  $("#back").addEventListener("click", () => void showHome());
  $("#go").addEventListener("click", () => void requestJob());
  $<HTMLTextAreaElement>("#desc").focus({ preventScroll: true });
  startNearby();
}

async function requestJob() {
  if (!located) return toast("Turn on location so we know where to send the technician", "error");
  const desc = $<HTMLTextAreaElement>("#desc").value.trim();
  if (desc.length < 3) return toast("Tell the technician what needs fixing", "error");
  const btn = $<HTMLButtonElement>("#go");
  btn.disabled = true;
  btn.textContent = "Requesting";
  try {
    const r = await api<{ job: JobView }>("POST", "/jobs", { skill_id: skill!.id, description: desc, address, location: here });
    trackJob(r.job);
  } catch (e) {
    const msg = (e as Error).message;
    toast(msg, "error");
    if (msg.includes("already have")) void resume();
    btn.disabled = false;
    btn.textContent = `Request ${skill!.name.toLowerCase()}`;
  }
}

function clearTracking() {
  chatReset();
  workerMarker?.remove();
  workerMarker = null;
  line?.remove();
  line = null;
}

function trackJob(j: JobView) {
  view = "job";
  job = j;
  skill = j.skill;
  renderKey = "";
  lastNego = "";
  lastStatus = "";
  fitted = false;
  ensurePin(j.location);
  stopPoll?.();
  const id = j.id;
  stopPoll = poll(async () => {
    const r = await api<{ job: JobView }>("GET", `/jobs/${id}`);
    job = r.job;
    renderJob();
    if (["paid", "cancelled"].includes(r.job.status) && renderKey.startsWith(r.job.status)) stopPoll?.();
  }, 2200);
  renderJob();
}

function renderJob() {
  const j = job!;
  const key = j.status;
  if (key !== renderKey) {
    // The technician let go because they couldn't agree a price: the request is back out to the others.
    if (lastStatus === "negotiating" && j.status === "searching") toast("Your technician couldn't take the job. Finding someone else.", "info");
    // Agreeing the price sends the technician off straight away.
    if (lastStatus === "negotiating" && (j.status === "accepted" || j.status === "arrived") && j.worker) {
      toast(`Price agreed. ${j.worker.name.split(" ")[0]} ${j.status === "arrived" ? "is already here." : "is on the way."}`, "success");
    }
    lastStatus = j.status;
    renderKey = key;
    lastNego = "";
    renderJobSheet(j);
  }
  updateLive(j);
}

function techCard(j: JobView) {
  const w = j.worker!;
  return `<div class="tech">
      <div class="avatar-lg"${w.has_photo ? ` data-photo="${esc(w.id)}"` : ""}>${esc(w.initials)}</div>
      <div class="grow"><div class="strong">${esc(w.name)}</div>
        <div class="small muted">${w.rating ? `${w.rating.toFixed(1)} ★ · ` : ""}${esc(j.skill.name)}</div></div>
      <div class="tech-actions">${chatButton()}</div>
    </div>`;
}

const agreedRow = (j: JobView) =>
  j.agreed_price !== undefined ? `<div class="row between small" style="margin-top:10px"><span class="muted">Agreed price</span><b class="num">${money(j.agreed_price)}</b></div>` : "";

function confirmCancel(j: JobView) {
  const { el, close } = openSheet(
    `<div class="so-ic">${icon("x")}</div><h2>Cancel this request?</h2>
    <p class="small muted" style="margin:4px 0 18px">${j.worker ? `${esc(j.worker.name.split(" ")[0])} will be told you cancelled.` : "We'll stop looking for a technician."}</p>
    <button class="btn btn-danger btn-lg" id="ccYes">Yes, cancel</button>
    <button class="btn btn-secondary btn-lg" id="ccNo" style="margin-top:10px">Keep my request</button>`,
    "signout",
  );
  el.querySelector("#ccNo")!.addEventListener("click", close);
  el.querySelector("#ccYes")!.addEventListener("click", async () => {
    try {
      await api("POST", `/jobs/${j.id}/cancel`, {});
      close();
      toast("Request cancelled");
      stopPoll?.();
      void showHome();
    } catch (e) {
      toast((e as Error).message, "error");
    }
  });
}

function renderJobSheet(j: JobView) {
  const cancelBtn = `<button class="link-btn block mt" id="cancel">Cancel request</button>`;
  switch (j.status) {
    case "searching":
      render(`<div class="center">
        <div class="radar sk-${j.skill.id}"><i></i><i></i><i></i><b>${icon(j.skill.icon)}</b></div>
        <h2>Finding your ${esc(j.skill.name.toLowerCase())}</h2>
        <p class="sub">${esc(j.description)}</p>
        <p class="small muted" id="notified" style="margin:-8px 0 8px"></p>
        ${cancelBtn}</div>`);
      break;
    case "unmatched":
      render(`<div class="center">${badge("alert", "amber")}<h2>No technician available</h2>
        <p class="sub">Nobody nearby could take it right now. Try again in a moment.</p>
        <button class="btn btn-primary btn-lg" id="retry">Search again</button>
        <button class="link-btn block mt" id="cancel">Cancel request</button></div>`);
      $("#retry").addEventListener("click", async () => {
        try {
          const r = await api<{ job: JobView }>("POST", `/jobs/${j.id}/retry`);
          job = r.job;
          renderKey = "";
          renderJob();
        } catch (e) {
          toast((e as Error).message, "error");
        }
      });
      break;
    case "negotiating":
      void refreshAvail().then(() => {
        lastNego = "";
        if (job?.status === "negotiating") updateLive(job);
      });
      render(`<div class="stagger">${techCard(j)}
        <div class="eta-line"><div class="small muted" id="dist"></div></div>
        <button class="btn btn-secondary" data-chat type="button">${icon("message")} Chat with ${esc(j.worker!.name.split(" ")[0])} about the job</button>
        <div class="nego" id="nego"></div>
        ${cancelBtn}</div>`);
      break;
    case "accepted":
      render(`${techCard(j)}
        <div class="eta-line"><div class="eta-big" id="eta">-</div><div class="small" id="dist"></div></div>
        ${agreedRow(j)}${cancelBtn}`);
      break;
    case "arrived":
      render(`${techCard(j)}
        <div class="eta-line"><div class="eta-big">Has arrived</div></div>
        <p class="sub" style="margin:0">Meet them at your location.</p>${agreedRow(j)}${cancelBtn}`);
      break;
    case "in_progress":
      render(`${techCard(j)}
        <div class="eta-line"><div class="eta-big">Work in progress</div></div>
        <p class="sub" style="margin:0">You'll pay the agreed ${money(j.agreed_price ?? j.quoted_price)} once the job is done.</p>`);
      break;
    case "completed":
      void renderPayment(j);
      break;
    case "paid":
      renderRate(j);
      break;
    case "cancelled":
      render(`<div class="center">${badge("x", "red")}<h2>Request cancelled</h2>
        <p class="sub">${esc(j.cancel_reason || "")}</p><button class="btn btn-primary btn-lg" id="home">Back to home</button></div>`);
      $("#home").addEventListener("click", () => void showHome());
      break;
  }
  document.getElementById("cancel")?.addEventListener("click", () => confirmCancel(j));
}

function updateLive(j: JobView) {
  const w = j.worker;
  // Online technicians stay on the map while we search, and leave it once someone has the job.
  if (j.status === "searching") {
    if (!stopNearby) startNearby();
  } else if (stopNearby || techMarkers.size) stopTechs();

  const nf = document.getElementById("notified");
  if (nf && j.notified !== undefined) nf.textContent = `Sent to ${j.notified} technician${j.notified === 1 ? "" : "s"} nearby. First to accept gets the job.`;

  if (w && ["negotiating", "accepted", "arrived", "in_progress"].includes(j.status)) chatSync(j, w.name);

  const nego = document.getElementById("nego");
  if (nego && w && j.status === "negotiating") {
    const k = negoKey(j);
    if (k !== lastNego) {
      lastNego = k;
      const opts = {
        available: avail,
        topUp: (needed: number) =>
          deposit(async () => {
            await refreshAvail();
            lastNego = "";
            if (job) updateLive(job);
          }, Math.ceil(needed)),
      };
      nego.innerHTML = negoHtml(j, "customer", w.name.split(" ")[0], opts);
      bindNego(
        nego,
        j,
        (nj) => {
          job = nj;
          renderJob();
        },
        opts,
      );
    }
  }

  if (w?.location && ["accepted", "arrived", "in_progress"].includes(j.status)) {
    if (!workerMarker) {
      workerMarker = new GlideMarker(map, w.location, "worker");
      line = routeLine(map, w.location, j.location);
    } else {
      workerMarker.moveTo(w.location, 2000);
      line?.setLatLngs([[w.location.lat, w.location.lng], [j.location.lat, j.location.lng]]);
    }
    if (!fitted) {
      fit(map, [w.location, j.location]);
      fitted = true;
    }
  }
  const d = document.getElementById("dist");
  if (d && w && (j.status === "accepted" || j.status === "negotiating")) d.textContent = `${w.name.split(" ")[0]} is ${fmtDist(w.distance_km || 0)} away`;
  if (j.status === "accepted" && w) {
    const eta = document.getElementById("eta");
    if (eta) eta.textContent = `Arrives in ${fmtEta(w.eta_sec || 0)}`;
  }
}

/* payment + rating */

async function renderPayment(j: JobView) {
  const total = j.final_price ?? j.quoted_price;
  render(`<div class="center"><div class="spinner"></div></div>`);
  let balance = 0;
  try {
    balance = (await api<CustomerProfile>("GET", "/customer/profile")).balance;
  } catch (e) {
    toast((e as Error).message, "error");
  }
  if (job?.id !== j.id || job.status !== "completed") return;
  const short = Math.max(0, Math.round((total - balance) * 100) / 100);
  render(`<div class="stagger">
    <div class="center">${badge("check", "green")}<h2>Job complete</h2>
    <p class="sub">${esc(j.worker?.name || "Your technician")} finished the ${esc(j.skill.name.toLowerCase())} job.</p></div>
    <div class="box row between"><span class="muted">Agreed price</span><span class="price-tag">${money(total)}</span></div>
    <div class="row between small" style="margin:12px 2px"><span class="muted">Your QuickFix balance</span><b class="num" style="color:${short ? "var(--red)" : "var(--green)"}">${money(balance)}</b></div>
    <button class="btn btn-primary btn-lg" id="pay">${short ? `Top up ${money(short)} to pay` : `Pay ${money(total)}`}</button></div>`);
  $("#pay").addEventListener("click", () => (short ? deposit(() => void renderPayment(j), Math.ceil(short)) : void pay(j)));
}

async function pay(j: JobView) {
  const overlay = document.createElement("div");
  overlay.className = "overlay center-modal";
  overlay.innerHTML = `<div class="modal-card pop"><div class="spinner"></div><h2>Processing payment</h2></div>`;
  document.body.appendChild(overlay);
  try {
    await new Promise((r) => setTimeout(r, 1600));
    const r = await api<{ job: JobView }>("POST", `/jobs/${j.id}/pay`, {});
    job = r.job;
    renderKey = "";
    renderJob();
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    overlay.remove();
  }
}

function renderRate(j: JobView) {
  if (j.rating) {
    render(`<div class="center">${badge("check", "green")}<h2>All done</h2><p class="sub">Thanks for rating. See you next time.</p>
      <button class="btn btn-primary btn-lg" id="home">Back to home</button></div>`);
    $("#home").addEventListener("click", () => void showHome());
    return;
  }
  let rating = 5;
  const p = j.payment;
  render(`<div class="center">${badge("check", "green")}<h2>Payment received</h2>
    <p class="sub">${money(p?.total_amount ?? j.quoted_price)} · Paid through QuickFix · Ref ${esc(p?.transaction_reference || "")}</p></div>
    <div class="box center"><div class="strong">How was ${esc(j.worker?.name || "your technician")}?</div>
      <div class="stars-input" id="stars">${[1, 2, 3, 4, 5].map((n) => `<button type="button" data-n="${n}" class="on" aria-label="${n} stars">${icon("star")}</button>`).join("")}</div>
      <div class="field" style="margin:0"><input id="review" placeholder="Leave a comment (optional)" maxlength="200"></div></div>
    <button class="btn btn-primary btn-lg mt" id="rate">Submit rating</button>
    <button class="link-btn block mt-s" id="skip">Skip</button>`);
  const paint = () => sheet.querySelectorAll<HTMLButtonElement>("#stars button").forEach((b) => b.classList.toggle("on", Number(b.dataset.n) <= rating));
  sheet.querySelectorAll<HTMLButtonElement>("#stars button").forEach((b) =>
    b.addEventListener("click", () => {
      rating = Number(b.dataset.n);
      paint();
    }),
  );
  $("#skip").addEventListener("click", () => void showHome());
  $("#rate").addEventListener("click", async () => {
    try {
      await api("POST", `/jobs/${j.id}/rate`, { rating, review: $<HTMLInputElement>("#review").value });
      toast("Thanks for your feedback", "success");
      void showHome();
    } catch (e) {
      toast((e as Error).message, "error");
    }
  });
}

/* -------------------------------------------------------------- boot */

async function resume() {
  const r = await api<{ job: JobView | null }>("GET", "/jobs/active");
  if (r.job) trackJob(r.job);
  else await showHome();
}

async function boot() {
  config = await api<Config>("GET", "/config");
  map = makeMap($("#map"), here);
  watchIdle(() => view === "job", () => user.full_name);
  // Location is looked for in the background: a job in progress doesn't need it, and the home screen shows
  // "Finding your location" until it arrives (or how to allow it, if the browser says no).
  followDevice();
  onLocationAllowed(() => void acquireLocation());
  void acquireLocation().then(() => {
    if (view === "home" && !located) void showHome(); // swap "Finding your location" for the help screen
  });
  await resume();
}

boot().catch((e) => {
  if ((e as Error).message !== "redirecting") toast((e as Error).message, "error");
});
