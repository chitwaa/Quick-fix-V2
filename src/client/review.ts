import { $, api, esc, hydratePhotos, icon, openSheet, toast } from "./lib";

/**
 * Admin review of technician applications: a filterable list of applicants, and for the selected one the full
 * application (everything they typed) with every uploaded document shown inline, plus automatic sanity checks
 * and the approve / reject decision.
 */

export interface AppSummary {
  user_id: string;
  name: string;
  phone: string;
  skills: string[];
  status: string;
  applied_at?: number;
  years_experience: number;
  city?: string;
  has_photo?: boolean;
}

interface Doc {
  id: string;
  type: string;
  label: string;
  review_status: string;
  data_url: string;
}

interface Detail {
  user_id: string;
  application_id: string;
  name: string;
  phone: string;
  status: string;
  rejection_reason?: string;
  applied_at?: number;
  verified_at?: number;
  nrc: string;
  years_experience: number;
  bio: string;
  trades: string[];
  base_district: string;
  next_of_kin?: { name: string; relationship: string; phone: string };
  details?: {
    email: string;
    dob: string;
    address: string;
    province: string;
    city: string;
    service_areas: string;
    skills_text: string;
    rates: string;
    previous_work: string;
  };
  required_docs: string[];
  docs: Doc[];
}

type Filter = "pending" | "verified" | "rejected" | "all";

let apps: AppSummary[] = [];
let filter: Filter = "pending";
let selected = "";
let onChanged: () => void = () => undefined;
let listKey = "";
const cache = new Map<string, Detail>();

const layout = () => $("#reviewLayout");
/** Belt and braces: the server only stores real base64 images/PDFs, and anything else is dropped here before it can reach the page. */
const SAFE = /^data:(image\/(jpeg|jpg|png|webp|gif)|application\/pdf);base64,[A-Za-z0-9+/]+={0,2}$/;
const safe = (u: string) => (SAFE.test(u) ? u : "");
const isPdf = (d: Doc) => d.data_url.startsWith("data:application/pdf");
const when = (t?: number) => (t ? new Date(t).toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "-");

function ago(t?: number) {
  if (!t) return "";
  const m = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  if (m < 1440) return `${Math.round(m / 60)} h ago`;
  return `${Math.round(m / 1440)} d ago`;
}

const chip = (status: string) => {
  const m: Record<string, [string, string]> = { verified: ["Verified", "green"], rejected: ["Rejected", "red"], pending: ["Needs review", "amber"], approved: ["Approved", "green"] };
  const [t, c] = m[status] || [status, ""];
  return `<span class="chip ${c}">${t}</span>`;
};

const initials = (n: string) => n.split(/\s+/).map((p) => p[0]).slice(0, 2).join("").toUpperCase();

/* ------------------------------------------------------------- list */

export function initReview(changed: () => void) {
  onChanged = changed;
  $("#appFilter").addEventListener("click", (e) => {
    const b = (e.target as Element).closest<HTMLButtonElement>("button[data-f]");
    if (!b) return;
    filter = b.dataset.f as Filter;
    listKey = "";
    paintApplicants(apps);
  });
  $("#appList").addEventListener("click", (e) => {
    const it = (e.target as Element).closest<HTMLElement>("[data-id]");
    if (it) void openApplicant(it.dataset.id!);
  });
}

export function paintApplicants(list: AppSummary[]) {
  apps = list;
  const count = (s: Filter) => (s === "all" ? apps.length : apps.filter((a) => a.status === s).length);
  const tabs: [Filter, string][] = [["pending", "Needs review"], ["verified", "Verified"], ["rejected", "Rejected"], ["all", "All"]];
  $("#appFilter").innerHTML = tabs.map(([f, l]) => `<button data-f="${f}" class="${filter === f ? "on" : ""}">${l}<b>${count(f)}</b></button>`).join("");

  const shown = apps
    .filter((a) => filter === "all" || a.status === filter)
    .sort((a, b) => (a.status === "pending" ? 0 : 1) - (b.status === "pending" ? 0 : 1) || (b.applied_at ?? 0) - (a.applied_at ?? 0));
  const html = shown.length
    ? shown
        .map(
          (a) => `<button class="app-item ${a.user_id === selected ? "sel" : ""}" data-id="${a.user_id}">
        <span class="avatar-lg"${a.has_photo ? ` data-photo="${a.user_id}"` : ""}>${esc(initials(a.name))}</span>
        <span class="grow"><b>${esc(a.name)}</b>
          <small>${esc(a.skills.join(", ") || "No trade")} · ${esc(a.city || "")}</small>
          <small>${a.applied_at ? `Applied ${ago(a.applied_at)}` : "Added by admin setup"}</small></span>
        ${chip(a.status)}</button>`,
        )
        .join("")
    : `<p class="muted" style="padding:18px 6px">${filter === "pending" ? "Nobody is waiting for review." : "No applicants here yet."}</p>`;
  const key = filter + selected + html;
  if (key !== listKey) {
    listKey = key;
    $("#appList").innerHTML = html;
    hydratePhotos($("#appList"));
  }
  if (!selected && shown.length && matchMedia("(min-width: 861px)").matches) void openApplicant(shown[0].user_id);
}

/* ----------------------------------------------------------- detail */

async function openApplicant(id: string, fresh = false) {
  selected = id;
  listKey = "";
  paintApplicants(apps);
  layout().classList.add("has-selection");
  const pane = $("#appDetail");
  if (fresh) cache.delete(id);
  let d = cache.get(id);
  if (!d) {
    pane.innerHTML = `<div class="detail-loading"><div class="spinner"></div><p class="muted">Loading the application and its documents</p></div>`;
    try {
      d = await api<Detail>("GET", `/admin/applications/${id}`);
      cache.set(id, d);
    } catch (e) {
      pane.innerHTML = `<p class="muted" style="padding:20px">${esc((e as Error).message)}</p>`;
      return;
    }
  }
  if (selected !== id) return;
  renderDetail(d);
}

const row = (label: string, value?: string, cls = "") =>
  `<div class="dl-row"><dt>${esc(label)}</dt><dd class="${cls}">${value ? esc(value) : '<span class="faint">Not provided</span>'}</dd></div>`;

function checks(d: Detail) {
  const types = new Set(d.docs.map((x) => x.type));
  const missing = d.required_docs.filter((t) => !types.has(t));
  const age = d.details?.dob ? Math.floor((Date.now() - new Date(d.details.dob).getTime()) / 31557600000) : undefined;
  const out: [boolean, string][] = [
    [missing.length === 0, missing.length ? `Missing required documents (${missing.length})` : "All required documents uploaded"],
    [types.has("profilePhoto"), types.has("profilePhoto") ? "Profile photo provided" : "No profile photo"],
    [/^\d{6}\/\d{2}\/\d$/.test(d.nrc), /^\d{6}\/\d{2}\/\d$/.test(d.nrc) ? "NRC number format is valid" : "NRC number doesn't look like XXXXXX/XX/X"],
    [!!d.next_of_kin && d.next_of_kin.phone !== d.phone, d.next_of_kin ? "Next of kin has a different phone number" : "No next of kin on file"],
  ];
  if (age !== undefined) out.push([age >= 18, age >= 18 ? `Age ${age}, over 18` : `Age ${age}, under 18`]);
  return out;
}

function renderDetail(d: Detail) {
  const photo = d.docs.find((x) => x.type === "profilePhoto" && !isPdf(x));
  const x = d.details;
  const seeded = !d.applied_at;
  const imgs = d.docs.filter((x2) => !isPdf(x2));
  $("#appDetail").innerHTML = `<div class="detail stagger">
    <div class="detail-head">
      <button class="icon-btn only-mobile" id="detailBack" aria-label="Back to list">${icon("arrow-left")}</button>
      <div class="avatar-xl" id="detailAvatar">${esc(initials(d.name))}</div>
      <div class="grow"><h2>${esc(d.name)}</h2>
        <div class="muted small">${esc(d.phone)}${x?.email ? ` · ${esc(x.email)}` : ""}</div>
        <div class="small faint">${seeded ? "Account set up by an admin, no application form" : `${esc(d.application_id)} · applied ${when(d.applied_at)}`}</div></div>
      ${chip(d.status)}
    </div>
    ${d.status === "rejected" && d.rejection_reason ? `<div class="notice red">${icon("alert")}<div><b>Rejected</b><br>${esc(d.rejection_reason)}</div></div>` : ""}
    ${d.status === "verified" ? `<div class="notice green">${icon("check")}<div><b>Verified</b> ${d.verified_at ? `on ${when(d.verified_at)}` : ""}</div></div>` : ""}

    <div class="detail-grid">
      <section class="sec"><h3>Personal details</h3><dl>
        ${row("Full name", d.name)}${row("Phone", d.phone)}${row("Email", x?.email)}${row("NRC number", d.nrc, "mono")}
        ${row("Date of birth", x?.dob)}${row("Address", x?.address)}${row("Province", x?.province)}${row("City / town", x?.city || d.base_district)}</dl></section>
      <section class="sec"><h3>Professional</h3><dl>
        <div class="dl-row"><dt>Trades</dt><dd>${d.trades.map((t) => `<span class="chip">${esc(t)}</span>`).join(" ") || '<span class="faint">None</span>'}</dd></div>
        ${row("Experience", `${d.years_experience} year${d.years_experience === 1 ? "" : "s"}`)}${row("Service areas", x?.service_areas)}
        ${row("Specialisations", x?.skills_text)}${row("Rates", x?.rates)}${row("Biography", d.bio)}${row("Previous work", x?.previous_work)}</dl></section>
      <section class="sec"><h3>Next of kin</h3>${
        d.next_of_kin
          ? `<dl>${row("Name", d.next_of_kin.name)}${row("Relationship", d.next_of_kin.relationship)}
          <div class="dl-row"><dt>Phone</dt><dd><a href="tel:${esc(d.next_of_kin.phone)}">${esc(d.next_of_kin.phone)}</a></dd></div></dl>`
          : `<p class="muted small">No next of kin on file.</p>`
      }</section>
      <section class="sec"><h3>Checks</h3><ul class="checks">${checks(d)
        .map(([ok, t]) => `<li class="${ok ? "ok" : "bad"}">${icon(ok ? "check" : "alert")}<span>${esc(t)}</span></li>`)
        .join("")}</ul></section>
    </div>

    <section class="sec"><h3>Documents <span class="muted">(${d.docs.length})</span></h3>${
      d.docs.length
        ? `<div class="doc-grid">${d.docs
            .map(
              (doc, i) => `<figure class="doc-card" ${isPdf(doc) ? `data-pdf="${i}"` : `data-img="${imgs.indexOf(doc)}"`}>
            <div class="doc-media">${isPdf(doc) ? `<div class="pdf">${icon("file")}<b>PDF</b></div>` : safe(doc.data_url) ? `<img src="${esc(safe(doc.data_url))}" alt="${esc(doc.label)}" loading="lazy">` : `<div class="pdf">${icon("alert")}<b>Missing</b></div>`}</div>
            <figcaption><span>${esc(doc.label)}</span>${chip(doc.review_status)}</figcaption></figure>`,
            )
            .join("")}</div><p class="small faint" style="margin-top:8px">Click a document to enlarge it.</p>`
        : `<p class="muted small">No documents uploaded.</p>`
    }</section>

    <div class="decision-bar">${
      d.status === "verified"
        ? `<span class="muted small grow">This technician can take jobs.</span><button class="btn btn-danger btn-sm" id="reject">Revoke approval</button>`
        : `<button class="btn btn-danger btn-sm" id="reject">Reject</button><button class="btn btn-green" id="approve">Approve technician</button>`
    }</div>
  </div>`;

  const av = $("#detailAvatar");
  if (photo && safe(photo.data_url)) {
    av.style.backgroundImage = `url("${safe(photo.data_url)}")`;
    av.textContent = "";
  }
  $("#detailBack").addEventListener("click", () => {
    selected = "";
    layout().classList.remove("has-selection");
    listKey = "";
    paintApplicants(apps);
  });
  $("#appDetail").querySelectorAll<HTMLElement>("[data-img]").forEach((el) => el.addEventListener("click", () => lightbox(imgs, Number(el.dataset.img))));
  $("#appDetail").querySelectorAll<HTMLElement>("[data-pdf]").forEach((el) =>
    el.addEventListener("click", () => {
      const a = document.createElement("a");
      a.href = safe(d.docs[Number(el.dataset.pdf)].data_url);
      a.download = `${d.name.replace(/\s+/g, "-")}-${d.docs[Number(el.dataset.pdf)].type}.pdf`;
      a.click();
    }),
  );
  document.getElementById("approve")?.addEventListener("click", () => void decide(d, true));
  document.getElementById("reject")?.addEventListener("click", () => rejectSheet(d));
}

/* ---------------------------------------------------------- decisions */

async function decide(d: Detail, approve: boolean, reason = "") {
  try {
    await api("POST", `/admin/workers/${d.user_id}/review`, { approve, reason });
    toast(approve ? `${d.name} approved. They can go online now.` : `${d.name}'s application was rejected.`, approve ? "success" : "info");
    cache.delete(d.user_id);
    onChanged();
    await openApplicant(d.user_id, true);
  } catch (e) {
    toast((e as Error).message, "error");
  }
}

const REASONS = ["Documents are unclear. Please re-upload.", "NRC does not match the details given.", "Certificate is missing or not valid.", "Next of kin could not be reached.", "Profile photo does not show your face clearly."];

function rejectSheet(d: Detail) {
  const { el, close } = openSheet(`<form>
    <h2>${d.status === "verified" ? "Revoke approval" : "Reject application"}</h2>
    <p class="small muted">${esc(d.name)} sees this reason and can fix it and re-apply.</p>
    <div class="chips-row" style="margin-top:12px">${REASONS.map((r) => `<button type="button" class="chip-btn">${esc(r)}</button>`).join("")}</div>
    <div class="field"><label for="rjWhy">Reason</label><textarea id="rjWhy" rows="3" maxlength="200" placeholder="What needs to change?" required></textarea></div>
    <button class="btn btn-danger btn-lg" type="submit">${d.status === "verified" ? "Revoke approval" : "Reject application"}</button>
    <button class="link-btn block" id="rjCancel" type="button" style="margin-top:10px">Cancel</button></form>`);
  const why = $<HTMLTextAreaElement>("#rjWhy", el);
  el.querySelectorAll<HTMLButtonElement>(".chip-btn").forEach((b) => b.addEventListener("click", () => (why.value = b.textContent!)));
  el.querySelector("#rjCancel")!.addEventListener("click", close);
  el.querySelector("form")!.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!why.value.trim()) return;
    close();
    void decide(d, false, why.value.trim());
  });
}

/* ------------------------------------------------------------ lightbox */

function lightbox(imgs: Doc[], start: number) {
  let i = start;
  const ov = document.createElement("div");
  ov.className = "lightbox";
  ov.tabIndex = -1;
  const paint = () => {
    ov.innerHTML = `<button class="lb-x" aria-label="Close">${icon("x")}</button>
      ${imgs.length > 1 ? `<button class="lb-nav prev" aria-label="Previous">${icon("arrow-left")}</button><button class="lb-nav next" aria-label="Next">${icon("arrow-right")}</button>` : ""}
      <img src="${esc(safe(imgs[i].data_url))}" alt="${esc(imgs[i].label)}"><div class="lb-cap">${esc(imgs[i].label)} <span>${i + 1} / ${imgs.length}</span></div>`;
  };
  const go = (n: number) => {
    i = (n + imgs.length) % imgs.length;
    paint();
  };
  const close = () => {
    document.removeEventListener("keydown", key);
    ov.classList.add("closing");
    setTimeout(() => ov.remove(), 180);
  };
  const key = (e: KeyboardEvent) => {
    if (e.key === "Escape") close();
    else if (e.key === "ArrowRight") go(i + 1);
    else if (e.key === "ArrowLeft") go(i - 1);
  };
  ov.addEventListener("click", (e) => {
    const t = e.target as Element;
    if (t.closest(".lb-x") || t === ov) close();
    else if (t.closest(".prev")) go(i - 1);
    else if (t.closest(".next")) go(i + 1);
  });
  document.addEventListener("keydown", key);
  paint();
  document.body.appendChild(ov);
}
