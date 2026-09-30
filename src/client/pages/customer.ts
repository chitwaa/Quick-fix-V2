import type { JobView, LatLng, Skill } from "../../../shared/types";
import { $, api, esc, fmtDist, fmtEta, getPosition, icon, logout, money, poll, requireRole, reverseGeocode, setSheet, stars, toast } from "../lib";
import { centerOn, fit, GlideMarker, makeMap, routeLine } from "../map";

interface Config {
  commission_rate: number;
  skills: Skill[];
  demo_mode: boolean;
}

const user = requireRole("customer");
const sheet = $("#sheet");
const menuBtn = $("#menuBtn");
menuBtn.textContent = (user.full_name || "?")[0].toUpperCase();
menuBtn.addEventListener("click", () => {
  if (confirm(`Signed in as ${user.full_name} (${user.phone}).\n\nSign out?`)) logout();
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
let view: "home" | "compose" | "job" = "home";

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

function statusChip(j: JobView) {
  const m: Record<string, [string, string]> = {
    paid: ["Completed", "green"],
    cancelled: ["Cancelled", "red"],
    unmatched: ["No match", "amber"],
  };
  const [t, c] = m[j.status] || [j.status, "blue"];
  return `<span class="chip ${c}">${t}</span>`;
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

  render(`
    <h2>Hi ${esc(user.full_name.split(" ")[0])}</h2>
    <p class="sub">What needs fixing today?</p>
    <div class="skill-grid">
      ${config.skills
        .map(
          (s) => `<button class="skill" data-id="${s.id}" aria-label="${esc(s.name)}">
            <span class="ic">${icon(s.icon)}</span><span class="nm">${esc(s.name)}</span><span class="pr">from ${money(s.base_price)}</span>
          </button>`,
        )
        .join("")}
    </div>
    <div class="loc-row mt">
      ${icon("pin")}
      <div class="grow"><div class="small faint">Your location. Drag the pin to adjust.</div><div class="strong" id="addr">${esc(address)}</div></div>
    </div>
    <div id="recent"></div>`);
  sheet.querySelectorAll<HTMLButtonElement>(".skill").forEach((b) =>
    b.addEventListener("click", () => showCompose(config.skills.find((s) => s.id === b.dataset.id)!)),
  );
  centerOn(map, here);

  try {
    const { jobs } = await api<{ jobs: JobView[] }>("GET", "/jobs");
    if (view === "home" && jobs.length) {
      const recent = document.getElementById("recent");
      if (recent)
        recent.innerHTML = `<div class="label mt" style="margin-bottom:4px">Recent</div>${jobs
          .slice(0, 3)
          .map(
            (j) => `<div class="hist"><span class="tile-ic">${icon(j.skill.icon)}</span>
            <div class="grow"><div class="strong">${esc(j.skill.name)}${j.worker ? ` <span class="faint" style="font-weight:500">with ${esc(j.worker.name.split(" ")[0])}</span>` : ""}</div>
            <div class="small faint">${new Date(j.created_at).toLocaleDateString()} · ${esc(j.address)}</div></div>
            <div style="text-align:right"><div class="strong num">${money(j.final_price ?? j.quoted_price)}</div>${statusChip(j)}</div></div>`,
          )
          .join("")}`;
    }
  } catch {
    /* recent list is optional */
  }
}

async function showCompose(s: Skill) {
  view = "compose";
  skill = s;
  render(`
    <button class="link-btn" id="back">${icon("arrow-left")} Back</button>
    <div class="row mt-s"><span class="tile-ic">${icon(s.icon)}</span>
      <div class="grow"><h2>${esc(s.name)}</h2><div class="small muted">${esc(s.blurb)}</div></div></div>
    <div class="field mt"><label for="desc">What's the problem?</label>
      <textarea id="desc" rows="3" maxlength="300" placeholder="e.g. Kitchen tap is leaking and won't stop"></textarea></div>
    <div class="loc-row mb-s">
      ${icon("pin")}
      <div class="grow"><div class="small faint">Job location. Drag the pin to adjust.</div><div class="strong" id="addr">${esc(address)}</div></div>
    </div>
    <div class="box row between">
      <div><div class="small muted">Fixed callout price</div><div class="price-tag">${money(s.base_price)}</div></div>
      <div style="text-align:right"><span class="chip green" id="nearby">Checking nearby</span><div class="small faint mt-s">Pay by mobile money or cash</div></div>
    </div>
    <button class="btn btn-primary btn-lg mt" id="go">Request ${esc(s.name.toLowerCase())}</button>`);
  centerOn(map, here, map.getZoom());
  $("#back").addEventListener("click", () => void showHome());
  $("#go").addEventListener("click", () => void requestJob());
  $<HTMLTextAreaElement>("#desc").focus({ preventScroll: true });
  try {
    const n = await api<{ count: number }>("GET", `/nearby?skill_id=${s.id}`);
    const el = document.getElementById("nearby");
    if (el) {
      el.textContent = n.count ? `${n.count} nearby` : "None online";
      if (!n.count) el.className = "chip amber";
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
  const key = `${j.status}:${j.status === "searching" ? j.search_round : ""}`;
  if (key !== renderKey) {
    renderKey = key;
    renderJobSheet(j);
  }
  updateLive(j);
}

function techCard(j: JobView) {
  const w = j.worker!;
  return `<div class="row">
      <div class="avatar-lg">${esc(w.initials)}</div>
      <div class="grow"><div class="strong" style="font-size:1.02rem">${esc(w.name)}</div>
        <div class="small muted"><span class="rating-line">${stars(w.rating)} ${w.rating.toFixed(1)}</span> · ${w.jobs} jobs · ${esc(j.skill.name)}</div></div>
      <a class="icon-btn" href="tel:${esc(w.phone)}" aria-label="Call technician">${icon("phone")}</a>
    </div>`;
}

function renderJobSheet(j: JobView) {
  const cancelBtn = `<button class="link-btn block mt" id="cancel">Cancel request</button>`;
  switch (j.status) {
    case "searching":
      render(`<div class="center">
        <div class="radar"><i></i><i></i><i></i><b>${icon(j.skill.icon)}</b></div>
        <h2>Finding your ${esc(j.skill.name.toLowerCase())}</h2>
        <p class="sub">${j.search_round && j.search_round > 1 ? `Trying the next best technician (${j.search_round})` : "Matching you with the closest verified technician"}</p>
        <div class="box" style="text-align:left"><div class="label" style="margin-bottom:4px">Your request</div><div class="strong">${esc(j.description)}</div>
          <div class="small muted mt-s">${esc(j.address)} · <span class="num">${money(j.quoted_price)}</span></div></div>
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
        <div class="box mt"><div class="label">On the way</div>
          <div class="eta-big mt-s" id="eta">-</div>
          <div class="row between small muted mt-s"><span id="dist">-</span><span>${esc(j.address)}</span></div>
          <div class="bar mt-s"><i id="bar"></i></div></div>
        <div class="row between mt small"><span class="muted">Price</span><span class="strong num">${money(j.quoted_price)}</span></div>
        ${cancelBtn}`);
      break;
    case "arrived":
      render(`${techCard(j)}
        <div class="box mt center">${badge("pin")}<h2>Your technician has arrived</h2>
        <p class="sub" style="margin:0">Meet them at your location. They'll start once you're ready.</p></div>${cancelBtn}`);
      break;
    case "in_progress":
      render(`${techCard(j)}
        <div class="box mt center">${badge("tools")}<h2>Work in progress</h2>
        <p class="sub" style="margin:0">You'll pay once the job is done.</p></div>`);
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
    if (eta) eta.textContent = `Arriving in ${fmtEta(w.eta_sec || 0)}`;
    const d = document.getElementById("dist");
    if (d) d.textContent = `${fmtDist(w.distance_km || 0)} away`;
    const bar = document.getElementById("bar");
    if (bar) bar.style.width = `${Math.max(4, Math.min(100, (1 - (w.distance_km || 0) / startDist) * 100))}%`;
  }
}

/* payment + rating */

let payMethod: "mobile_money" | "cash" = "mobile_money";
let provider = "MTN MoMo";

function renderPayment(j: JobView) {
  const total = j.final_price ?? j.quoted_price;
  render(`
    <div class="center">${badge("check", "green")}<h2>Job complete</h2>
    <p class="sub">${esc(j.worker?.name || "Your technician")} finished the ${esc(j.skill.name.toLowerCase())} job.</p></div>
    <div class="box row between mb-s"><span class="muted">Total to pay</span><span class="price-tag">${money(total)}</span></div>
    <label class="pay-opt sel" id="optMomo"><input type="radio" name="pm" value="mobile_money" checked>
      <div class="grow"><div class="strong">Mobile money</div><div class="small muted">Approve the prompt on your phone</div></div>${icon("smartphone")}</label>
    <div class="providers" id="providers">${["MTN MoMo", "Airtel Money", "Zamtel Kwacha"]
      .map((p) => `<button type="button" class="${p === provider ? "on" : ""}" data-p="${p}">${p}</button>`)
      .join("")}</div>
    <label class="pay-opt" id="optCash"><input type="radio" name="pm" value="cash">
      <div class="grow"><div class="strong">Cash</div><div class="small muted">Pay ${esc(j.worker?.name.split(" ")[0] || "the technician")} directly</div></div>${icon("banknote")}</label>
    <button class="btn btn-primary btn-lg mt" id="pay">Pay ${money(total)}</button>`);
  const setMethod = (m: typeof payMethod) => {
    payMethod = m;
    $("#optMomo").classList.toggle("sel", m === "mobile_money");
    $("#optCash").classList.toggle("sel", m === "cash");
    $("#providers").style.display = m === "mobile_money" ? "flex" : "none";
  };
  sheet.querySelectorAll<HTMLInputElement>("input[name=pm]").forEach((i) => i.addEventListener("change", () => setMethod(i.value as typeof payMethod)));
  sheet.querySelectorAll<HTMLButtonElement>("#providers button").forEach((b) =>
    b.addEventListener("click", () => {
      provider = b.dataset.p!;
      sheet.querySelectorAll("#providers button").forEach((x) => x.classList.toggle("on", x === b));
    }),
  );
  setMethod("mobile_money");
  $("#pay").addEventListener("click", () => void pay(j, total));
}

async function pay(j: JobView, total: number) {
  const overlay = document.createElement("div");
  overlay.className = "overlay center-modal";
  overlay.innerHTML =
    payMethod === "mobile_money"
      ? `<div class="modal-card"><div class="spinner"></div><h2>Check your phone</h2>
         <p class="sub" style="margin-top:4px">A ${esc(provider)} prompt for ${money(total)} was sent to ${esc(user.phone)}. Enter your PIN to approve.</p></div>`
      : `<div class="modal-card"><div class="spinner"></div><h2>Recording payment</h2></div>`;
  document.body.appendChild(overlay);
  try {
    if (payMethod === "mobile_money") await new Promise((r) => setTimeout(r, 2800));
    const r = await api<{ job: JobView }>("POST", `/jobs/${j.id}/pay`, { method: payMethod, provider });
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
    <p class="sub">${money(p?.total_amount ?? j.quoted_price)} · ${p?.payment_method === "cash" ? "Cash" : esc(p?.provider || "Mobile money")} · Ref ${esc(p?.transaction_reference || "")}</p></div>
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
