import type { JobView, LatLng, Skill } from "../../../shared/types";
import { $, api, esc, fmtDist, fmtEta, getPosition, icon, logout, money, poll, requireRole, reverseGeocode, setSheet, stars, toast } from "../lib";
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
  render(`
    <div class="where">${icon("pin")}<div class="grow" style="min-width:0"><div class="small">Your location. Drag the pin to adjust.</div><div class="strong" id="addr">${esc(address)}</div></div></div>
    <div class="svc-strip" role="list">
      ${config.skills
        .map((s) => `<button class="svc" role="listitem" data-id="${s.id}" aria-label="${esc(s.name)}"><span class="ic">${icon(s.icon)}</span><span class="nm">${esc(s.name)}</span></button>`)
        .join("")}
    </div>`);
  sheet.querySelectorAll<HTMLButtonElement>(".svc").forEach((b) =>
    b.addEventListener("click", () => showCompose(config.skills.find((s) => s.id === b.dataset.id)!)),
  );
  centerOn(map, here);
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
  const key = `${j.status}:${j.status === "searching" ? j.search_round : ""}`;
  if (key !== renderKey) {
    renderKey = key;
    renderJobSheet(j);
  }
  updateLive(j);
}

function techCard(j: JobView) {
  const w = j.worker!;
  return `<div class="tech">
      <div class="avatar-lg">${esc(w.initials)}</div>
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
        <p class="sub" style="margin:0">Meet them at your location.</p>${cancelBtn}`);
      break;
    case "in_progress":
      render(`${techCard(j)}
        <div class="eta-line"><div class="eta-big">Work in progress</div></div>
        <p class="sub" style="margin:0">You'll pay once the job is done.</p>`);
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
