import type { Skill } from "../../../shared/types";
import { $, api, esc, icon, requireRole, toast } from "../lib";

interface DocDef {
  type: string;
  label: string;
  required: boolean;
  multiple?: boolean;
}
interface Upload {
  name: string;
  type: string;
  size: number;
  dataUrl: string;
}

const user = requireRole("worker");

const DOCS: DocDef[] = [
  { type: "nrcFront", label: "NRC / National ID - Front", required: true },
  { type: "nrcBack", label: "NRC / National ID - Back", required: true },
  { type: "certificate", label: "Professional Certificate", required: true },
  { type: "license", label: "Trade / Business License (if applicable)", required: false },
  { type: "proofOfAddress", label: "Proof of Address", required: true },
  { type: "profilePhoto", label: "Profile Photo", required: true },
  { type: "previousWork", label: "Previous Work (multiple images)", required: false, multiple: true },
];

const uploads: Record<string, Upload[]> = {};
const selectedSkills = new Set<string>();
let skills: Skill[] = [];
let step = 1;
const TOTAL = 4;

const val = (id: string) => ($(`#${id}`) as HTMLInputElement).value.trim();
const fmtSize = (b: number) => (b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`);

/** Downscale photos in the browser so uploads stay small and fast on mobile data. */
function compressImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read file"));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error("That image could not be opened"));
      img.onload = () => {
        const max = 1000;
        const k = Math.min(1, max / Math.max(img.width, img.height));
        const c = document.createElement("canvas");
        c.width = Math.round(img.width * k);
        c.height = Math.round(img.height * k);
        c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
        resolve(c.toDataURL("image/jpeg", 0.72));
      };
      img.src = reader.result as string;
    };
    reader.readAsDataURL(file);
  });
}

function readPdf(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    if (file.size > 600 * 1024) return reject(new Error("PDFs must be under 600 KB. Try a photo instead."));
    const r = new FileReader();
    // Some browsers label a PDF with an empty type; the server only accepts a proper application/pdf data URL.
    r.onload = () => resolve((r.result as string).replace(/^data:[^;]*;base64,/, "data:application/pdf;base64,"));
    r.onerror = () => reject(new Error("Could not read file"));
    r.readAsDataURL(file);
  });
}

/* ------------------------------------------------------------- uploads */

function buildUploadRows() {
  const list = $("#uploadList");
  DOCS.forEach((def) => {
    const row = document.createElement("div");
    row.className = "upload-row";
    row.innerHTML = `
      <div class="upload-row-head"><strong>${esc(def.label)}${def.required ? "" : " (optional)"}</strong>
        <small>${def.multiple ? "Multiple allowed" : "JPG, PNG or PDF"}</small></div>
      <label class="upload-dropzone" for="file-${def.type}">${icon("upload")} Tap to ${def.multiple ? "add images" : "upload"}${def.type === "profilePhoto" ? " (face clearly visible)" : ""}</label>
      <input type="file" id="file-${def.type}" accept="image/*,.pdf" ${def.multiple ? "multiple" : ""} hidden>
      <div class="upload-thumbs-row" id="thumbs-${def.type}"></div>`;
    list.appendChild(row);
    $<HTMLInputElement>(`#file-${def.type}`, row).addEventListener("change", (e) => void onFiles(def, e.target as HTMLInputElement));
  });
}

async function onFiles(def: DocDef, input: HTMLInputElement) {
  const files = Array.from(input.files || []);
  input.value = "";
  for (const file of files) {
    try {
      const isPdf = file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
      const dataUrl = isPdf ? await readPdf(file) : await compressImage(file);
      const item: Upload = { name: file.name, type: isPdf ? "application/pdf" : "image/jpeg", size: Math.round(dataUrl.length * 0.75), dataUrl };
      uploads[def.type] = def.multiple ? [...(uploads[def.type] || []), item].slice(0, 4) : [item];
    } catch (e) {
      toast((e as Error).message, "error");
    }
  }
  renderThumbs(def);
}

function renderThumbs(def: DocDef) {
  const row = $(`#thumbs-${def.type}`);
  row.innerHTML = "";
  (uploads[def.type] || []).forEach((u, i) => {
    const wrap = document.createElement("div");
    wrap.className = "upload-thumb-item";
    wrap.style.cssText = def.multiple ? "" : "width:100%;height:auto;display:flex;align-items:center;gap:.75rem";
    const thumb =
      u.type === "application/pdf"
        ? `<div class="upload-thumb">PDF</div>`
        : `<img src="${u.dataUrl}" alt="${esc(u.name)}" ${def.multiple ? "" : 'style="width:56px;height:56px;flex:none"'}>`;
    wrap.innerHTML = def.multiple
      ? `${thumb}<span class="remove-x" role="button" aria-label="Remove">${icon("x")}</span>`
      : `${thumb}<div class="upload-meta"><strong>${esc(u.name)}</strong><small>${fmtSize(u.size)} · ready to upload</small></div><button type="button" class="upload-remove">Remove</button>`;
    (wrap.querySelector(".remove-x, .upload-remove") as HTMLElement).addEventListener("click", () => {
      uploads[def.type].splice(i, 1);
      renderThumbs(def);
    });
    row.appendChild(wrap);
  });
}

/* --------------------------------------------------------------- steps */

function goTo(n: number) {
  step = n;
  document.querySelectorAll<HTMLElement>(".form-step").forEach((s) => (s.hidden = Number(s.dataset.step) !== n));
  document.querySelectorAll<HTMLElement>(".step-dot").forEach((d) => {
    const k = Number(d.dataset.step);
    d.classList.toggle("active", k === n);
    d.classList.toggle("done", k < n);
  });
  if (n === 4) buildReview();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function validate(n: number): boolean {
  const section = $(`.form-step[data-step="${n}"]`);
  for (const f of Array.from(section.querySelectorAll<HTMLInputElement>("[required]"))) {
    if (!f.value.trim()) {
      f.focus();
      toast("Please fill in all required fields", "error");
      return false;
    }
  }
  if (n === 1 && val("kinPhone").replace(/\D/g, "").slice(-9) === user.phone.replace(/\D/g, "").slice(-9)) {
    toast("Next of kin must have a different phone number from yours", "error");
    return false;
  }
  if (n === 2 && selectedSkills.size === 0) {
    toast("Pick at least one trade", "error");
    return false;
  }
  if (n === 3) {
    const missing = DOCS.filter((d) => d.required && !uploads[d.type]?.length);
    if (missing.length) {
      toast(`Missing: ${missing.map((d) => d.label.split(" - ")[0]).join(", ")}`, "error");
      return false;
    }
  }
  return true;
}

document.querySelectorAll("[data-next]").forEach((b) => b.addEventListener("click", () => validate(step) && goTo(Math.min(step + 1, TOTAL))));
document.querySelectorAll("[data-back]").forEach((b) => b.addEventListener("click", () => goTo(Math.max(step - 1, 1))));

function tradeNames() {
  return skills.filter((s) => selectedSkills.has(s.id)).map((s) => s.name).join(", ");
}

function buildReview() {
  const cell = ([l, v]: string[]) => `<div><span>${esc(l)}</span><strong>${esc(v || "-")}</strong></div>`;
  $("#reviewPersonal").innerHTML = [
    ["Full Name", val("fullName")],
    ["Phone Number", val("phone")],
    ["Email", val("email")],
    ["NRC Number", val("nrcNumber")],
    ["Date of Birth", val("dob")],
    ["Address", val("address")],
    ["Province", val("province")],
    ["City / Town", val("city")],
    ["Next of kin", `${val("kinName")} (${val("kinRel")})`],
    ["Next of kin phone", val("kinPhone")],
  ].map(cell).join("");
  $("#reviewProfessional").innerHTML = [
    ["Trades", tradeNames()],
    ["Experience (years)", val("experience")],
    ["Service Areas", val("serviceAreas")],
    ["Skills", val("skills")],
    ["Rates", val("rates")],
    ["Biography", val("bio")],
  ].map(cell).join("");
  $("#reviewDocs").innerHTML = DOCS.map((d) => {
    const n = uploads[d.type]?.length || 0;
    return `<span class="review-doc-chip ${n ? "ok" : "missing"}">${n ? icon("check") : ""} ${esc(d.label.split(" (")[0])}${d.multiple && n ? ` (${n})` : ""}</span>`;
  }).join("");
}

/* -------------------------------------------------------------- submit */

$("#regForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!["confirm1", "confirm2", "confirm3"].every((id) => $<HTMLInputElement>(`#${id}`).checked)) {
    return toast("Please tick all three confirmations", "error");
  }
  const btn = $<HTMLButtonElement>("#submitBtn");
  btn.disabled = true;
  btn.textContent = "Uploading";
  try {
    const docs: Record<string, unknown> = {};
    for (const d of DOCS) {
      const items = uploads[d.type] || [];
      if (items.length) docs[d.type] = d.multiple ? items.map(({ name, dataUrl }) => ({ name, dataUrl })) : { name: items[0].name, dataUrl: items[0].dataUrl };
    }
    const r = await api<{ ok: boolean }>("POST", "/worker/apply", {
      full_name: val("fullName"),
      email: val("email"),
      national_id_number: val("nrcNumber"),
      dob: val("dob"),
      address: val("address"),
      province: val("province"),
      city: val("city"),
      next_of_kin: { name: val("kinName"), relationship: val("kinRel"), phone: val("kinPhone") },
      skill_ids: [...selectedSkills],
      years_experience: Number(val("experience")),
      service_areas: val("serviceAreas"),
      skills_text: val("skills"),
      bio: val("bio"),
      rates: val("rates"),
      previous_work: val("prevWork"),
      docs,
    });
    $("#wizardContainer")
      .querySelectorAll<HTMLElement>(":scope > .card, :scope > .wizard-head, :scope > .back-link, #regForm")
      .forEach((el) => {
        if (el.id !== "confirmScreen") el.hidden = true;
      });
    $("#confirmAppId").textContent = `TECH-${new Date().getFullYear()}-${user.id.slice(-5).toUpperCase()}`;
    $("#confirmScreen").hidden = false;
    window.scrollTo({ top: 0 });
  } catch (ex) {
    toast((ex as Error).message, "error");
    btn.disabled = false;
    btn.textContent = "Submit for Verification";
  }
});

/* ---------------------------------------------------------------- boot */

async function boot() {
  const cfg = await api<{ skills: Skill[] }>("GET", "/config");
  skills = cfg.skills;
  const pick = $("#tradePick");
  pick.innerHTML = skills.map((s) => `<button type="button" data-id="${s.id}">${icon(s.icon)} ${esc(s.name)}</button>`).join("");
  pick.querySelectorAll<HTMLButtonElement>("button").forEach((b) =>
    b.addEventListener("click", () => {
      const id = b.dataset.id!;
      selectedSkills.has(id) ? selectedSkills.delete(id) : selectedSkills.add(id);
      b.classList.toggle("on", selectedSkills.has(id));
    }),
  );
  $<HTMLInputElement>("#phone").value = user.phone;
  $<HTMLInputElement>("#fullName").value = user.full_name;
  buildUploadRows();

  const st = await api<{ worker: { verification_status: string } | null }>("GET", "/worker/state");
  if (st.worker && ["pending", "verified"].includes(st.worker.verification_status)) location.replace("worker.html");
}

boot().catch((e) => {
  if ((e as Error).message !== "redirecting") toast((e as Error).message, "error");
});
