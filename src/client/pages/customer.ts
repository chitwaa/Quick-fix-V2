import type { CustomerProfile, JobView, LatLng, Skill } from "../../../shared/types";
import { $, api, confirmSignOut, countUp, esc, fmtDist, fmtEta, getPosition, icon, money, moneySheet, poll, requireRole, reverseGeocode, setSheet, toast } from "../lib";
import { centerOn, fit, GlideMarker, makeMap, routeLine } from "../map";
import { chatButton, chatReset, chatSync } from "../chat";

interface Config {
  commission_rate: number;
  skills: Skill[];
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
let pin: GlideMarker;
let workerMarker: GlideMarker | null = null;
let line: L.Polyline | null = null;
let here: LatLng = { lat: -15.4167, lng: 28.2833 };
let address = "Locating you";
let skill: Skill | null = null;
let job: JobView | null = null;
let renderKey = "";
let startDist = 0;
let stopPoll: (() => void) | null = null;
let fitted = false;
let view: "home" | "compose" | "job" | "profile" = "home";
let lastPriceAt = 0;

const render = (html: string) => setSheet(sheet, html);

/* ------------------------------------------------------------ helpers */

function setAddress(text: string) {
  address = text;
  const el = document.getElementById("addr");
  if (el) el.textContent = text;
}

async function relocate(p: LatLng) {
  here = p;
  setAddress("Finding address");
  setAddress(await reverseGeocode(p));
}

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
  renderKey = "";
  fitted = false;
  stopPoll?.();
  stopPoll = null;
  clearTracking();
  pin.marker.dragging?.enable();

  chatReset();
  render(`${tabsHtml("book")}
    <div class="where">${icon("pin")}<div class="grow" style="min-width:0"><div class="small">Your location. Drag the pin to adjust.</div><div class="strong" id="addr">${esc(address)}</div></div></div>
    <div class="svc-strip" role="list">
      ${config.skills
        .map((s) => `<button class="svc" role="listitem" data-id="${s.id}" aria-label="${esc(s.name)}"><span class="ic">${icon(s.icon)}</span><span class="nm">${esc(s.name)}</span></button>`)
        .join("")}
    </div>`);
  sheet.querySelectorAll<HTMLButtonElement>(".svc").forEach((b) =>
    b.addEventListener("click", () => showCompose(config.skills.find((s) => s.id === b.dataset.id)!)),
  );
  bindTabs();
  centerOn(map, here);
}

/* ------------------------------------------------------------ profile */

async function showProfile() {
  view = "profile";
  renderKey = "";
  stopPoll?.();
  stopPoll = null;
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
    <div class="wallet-card"><div class="lbl">QuickFix balance</div><div class="bal" id="bal">${money(0)}</div>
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
    if (p.balance < 10) return toast("You need at least K10 to withdraw", "error");
    moneySheet({
      title: "Withdraw",
      sub: `Available <b class="num">${money(p.balance)}</b>. Minimum K10.`,
      cta: "Withdraw",
      phone: user.phone,
      amount: p.balance,
      max: p.balance,
      onSubmit: async (amount, provider, phone) => {
        const r = await api<{ reference: string }>("POST", "/customer/withdraw", { amount, provider, phone });
        return `${money(amount)} sent to ${provider} (${r.reference}, simulated)`;
      },
      onDone: () => void showProfile(),
    });
  });
  $("#out").addEventListener("click", () => confirmSignOut(user.full_name));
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
      <div class="grow"><h2>${esc(s.name)}</h2><div class="small muted" id="nearby">Checking nearby</div></div>
      <div class="price-tag">${money(s.base_price)}</div>
    </div>
    <div class="field mt"><textarea id="desc" rows="2" maxlength="300" aria-label="What's the problem?" placeholder="What's the problem? e.g. Gate hinge is broken"></textarea></div>
    <div class="where" style="padding-bottom:6px">${icon("pin")}<div class="strong" id="addr">${esc(address)}</div></div>
    <button class="btn btn-primary btn-lg" id="go">Request ${esc(s.name.toLowerCase())}</button>`);
  centerOn(map, here, map.getZoom());
  $("#back").addEventListener("click", () => void showHome());
  $("#go").addEventListener("click", () => void requestJob());
  $<HTMLTextAreaElement>("#desc").focus({ preventScroll: true });
  try {
    const n = await api<{ count: number }>("GET", `/nearby?skill_id=${s.id}`);
    const el = document.getElementById("nearby");
    if (el) {
      el.textContent = n.count ? `${n.count} online near you` : "No one online right now";
    }
  } catch {
    /* ignore */
  }
}

async function requestJob() {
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
  renderKey = "";
  fitted = false;
  pin.marker.dragging?.disable();
  pin.moveTo(j.location, 300);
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
    renderKey = key;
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
      <div class="tech-actions">${chatButton()}<a class="icon-btn" href="tel:${esc(w.phone)}" aria-label="Call technician">${icon("phone")}</a></div>
    </div>`;
}

function renderJobSheet(j: JobView) {
  const cancelBtn = `<button class="link-btn block mt" id="cancel">Cancel request</button>`;
  switch (j.status) {
    case "searching":
      render(`<div class="center">
        <div class="radar"><i></i><i></i><i></i><b>${icon(j.skill.icon)}</b></div>
        <h2>Finding your ${esc(j.skill.name.toLowerCase())}</h2>
        <p class="sub">${esc(j.description)}</p>
        <p class="small muted" id="notified" style="margin:-8px 0 8px"></p>
        ${cancelBtn}</div>`);
      break;
    case "unmatched":
      render(`<div class="center">${badge("alert", "amber")}<h2>No technician available</h2>
        <p class="sub">Everyone nearby is busy right now. Try again in a moment.</p>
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
    case "accepted":
      render(`${techCard(j)}
        <div class="eta-line"><div class="eta-big" id="eta">-</div><div class="small" id="dist"></div></div>
        ${cancelBtn}`);
      break;
    case "arrived":
      render(`${techCard(j)}
        <div class="eta-line"><div class="eta-big">Has arrived</div></div>
        <p class="sub" style="margin:0">Meet them at your location.</p><div class="price-note" id="priceNote" hidden></div>${cancelBtn}`);
      break;
    case "in_progress":
      render(`${techCard(j)}
        <div class="eta-line"><div class="eta-big">Work in progress</div></div>
        <p class="sub" style="margin:0">You'll pay once the job is done.</p><div class="price-note" id="priceNote" hidden></div>`);
      break;
    case "completed":
      renderPayment(j);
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
  document.getElementById("cancel")?.addEventListener("click", async () => {
    if (!confirm("Cancel this request?")) return;
    try {
      await api("POST", `/jobs/${j.id}/cancel`, {});
      toast("Request cancelled");
      stopPoll?.();
      void showHome();
    } catch (e) {
      toast((e as Error).message, "error");
    }
  });
}

function updateLive(j: JobView) {
  const w = j.worker;
  const pn = document.getElementById("priceNote");
  if (pn) {
    if (j.price_reason && j.final_price) {
      pn.hidden = false;
      pn.innerHTML = `${icon("alert")}<div><b>Price updated to ${money(j.final_price)}</b> (was ${money(j.quoted_price)})<br><span>${esc(j.price_reason)}</span></div>`;
    } else pn.hidden = true;
  }
  if (j.price_updated_at && j.price_updated_at !== lastPriceAt) {
    if (lastPriceAt) toast(`Your technician updated the price to ${money(j.final_price ?? j.quoted_price)}`);
    lastPriceAt = j.price_updated_at;
  }
  const nf = document.getElementById("notified");
  if (nf && j.notified !== undefined) nf.textContent = `Sent to ${j.notified} technician${j.notified === 1 ? "" : "s"} nearby. First to accept gets the job.`;
  if (w && ["accepted", "arrived", "in_progress"].includes(j.status)) chatSync(j, w.name);
  if (w?.location && ["accepted", "arrived", "in_progress"].includes(j.status)) {
    if (!workerMarker) {
      workerMarker = new GlideMarker(map, w.location, "worker");
      line = routeLine(map, w.location, j.location);
      startDist = Math.max(w.distance_km || 0.1, 0.1);
    } else {
      workerMarker.moveTo(w.location, 2000);
      line?.setLatLngs([[w.location.lat, w.location.lng], [j.location.lat, j.location.lng]]);
    }
    if (!fitted) {
      fit(map, [w.location, j.location]);
      fitted = true;
    }
  }
  if (j.status === "accepted" && w) {
    const eta = document.getElementById("eta");
    if (eta) eta.textContent = `Arrives in ${fmtEta(w.eta_sec || 0)}`;
    const d = document.getElementById("dist");
    if (d) d.textContent = `${fmtDist(w.distance_km || 0)} away`;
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
    <div class="box row between"><span class="muted">Total to pay</span><span class="price-tag">${money(total)}</span></div>
    ${j.price_reason && j.final_price ? `<p class="small muted" style="margin:10px 2px 0">Price changed from ${money(j.quoted_price)}: ${esc(j.price_reason)}</p>` : ""}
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
  const { pos } = await getPosition();
  here = pos;
  map = makeMap($("#map"), here);
  pin = new GlideMarker(map, here, "customer", true);
  pin.marker.on("dragend", () => void relocate(pin.position));
  await resume();
  void relocate(here);
}

boot().catch((e) => {
  if ((e as Error).message !== "redirecting") toast((e as Error).message, "error");
});
