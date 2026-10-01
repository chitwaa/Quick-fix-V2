import type { LatLng, Role } from "../../shared/types";

export const LUSAKA: LatLng = { lat: -15.4167, lng: 28.2833 };
const TOKEN = "qf_token";
const USER = "qf_user";

export interface SessionUser {
  id: string;
  phone: string;
  full_name: string;
  role: Role;
}

function read(key: string): string | null {
  try {
    const v = sessionStorage.getItem(key);
    if (v) return v;
    const shared = localStorage.getItem(key);
    if (shared) sessionStorage.setItem(key, shared);
    return shared;
  } catch {
    return null;
  }
}

export function setSession(token: string, user: SessionUser) {
  for (const s of [sessionStorage, localStorage]) {
    try {
      s.setItem(TOKEN, token);
      s.setItem(USER, JSON.stringify(user));
    } catch {
      /* storage unavailable */
    }
  }
}

export function getUser(): SessionUser | null {
  const raw = read(USER);
  return raw && read(TOKEN) ? (JSON.parse(raw) as SessionUser) : null;
}

/* ---- session activity: the server ends idle sessions, and keeps active ones alive ---- */

let lastActive = Date.now();
let busyFn: () => boolean = () => false;
/** Taps and key presses in the last 10 minutes count as "using the app". */
const recentlyActive = () => Date.now() - lastActive < 10 * 60_000;
for (const ev of ["pointerdown", "keydown", "touchstart", "wheel"]) addEventListener(ev, () => (lastActive = Date.now()), { passive: true });

function refreshToken(token: string) {
  for (const s of [sessionStorage, localStorage]) {
    try {
      s.setItem(TOKEN, token);
    } catch {
      /* storage unavailable */
    }
  }
}

export function logout(to = "index.html") {
  for (const s of [sessionStorage, localStorage]) {
    try {
      s.removeItem(TOKEN);
      s.removeItem(USER);
    } catch {
      /* ignore */
    }
  }
  location.href = to;
}

export function requireRole(role: Role): SessionUser {
  const u = getUser();
  if (!u || u.role !== role) {
    location.replace(`login.html?role=${role}`);
    throw new Error("redirecting");
  }
  return u;
}

export async function api<T = any>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const token = read(TOKEN);
  const res = await fetch(`/api${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      // Tells the server the person is really there, so it renews the session instead of letting it lapse.
      ...(recentlyActive() || busyFn() ? { "x-activity": "1" } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const fresh = res.headers.get("x-session-token");
  if (fresh) refreshToken(fresh);
  let json: any = {};
  try {
    json = await res.json();
  } catch {
    /* non-json */
  }
  if (res.status === 401 && token) logout(`login.html?role=${getUser()?.role ?? "customer"}&expired=1`);
  if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
  return json as T;
}

export const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) =>
  root.querySelector(sel) as T;

export const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export const money = (n: number) =>
  `${n < 0 ? "-" : ""}K${Math.abs(n).toLocaleString("en-ZM", {
    minimumFractionDigits: Math.abs(n) % 1 ? 2 : 0,
    maximumFractionDigits: 2,
  })}`;

export function fmtEta(sec: number): string {
  if (sec < 45) return "<1 min";
  if (sec < 90) return "1 min";
  return `${Math.round(sec / 60)} min`;
}

export const fmtDist = (km: number) => (km < 1 ? `${Math.max(10, Math.round((km * 1000) / 10) * 10)} m` : `${km.toFixed(1)} km`);

let toastTimer: number | undefined;
export function toast(msg: string, kind: "info" | "error" | "success" = "info") {
  let t = document.getElementById("toast");
  if (!t) {
    t = document.createElement("div");
    t.id = "toast";
    document.body.appendChild(t);
  }
  t.className = `toast show ${kind}`;
  t.textContent = msg;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t!.classList.remove("show"), 3800);
}

/** Development only: on localhost, ?fakeloc=lat,lng stands in for the device location so the app can be tried on a laptop. */
function fakeLoc(): LatLng | null {
  if (location.hostname !== "localhost") return null;
  try {
    const q = new URLSearchParams(location.search).get("fakeloc");
    if (q) sessionStorage.setItem("qf_fakeloc", q);
    const [lat, lng] = (sessionStorage.getItem("qf_fakeloc") || "").split(",").map(Number);
    return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
  } catch {
    return null;
  }
}

/** Follows the device's real position. Returns a stop function. */
export function watchDevicePosition(cb: (p: LatLng) => void): () => void {
  if (fakeLoc() || !("geolocation" in navigator)) return () => undefined;
  const id = navigator.geolocation.watchPosition((p) => cb({ lat: p.coords.latitude, lng: p.coords.longitude }), () => undefined, { enableHighAccuracy: true, maximumAge: 5000 });
  return () => navigator.geolocation.clearWatch(id);
}

export async function getPosition(): Promise<{ pos: LatLng; real: boolean }> {
  const fallback = () => ({
    pos: { lat: LUSAKA.lat + (Math.random() - 0.5) * 0.01, lng: LUSAKA.lng + (Math.random() - 0.5) * 0.01 },
    real: false,
  });
  const fake = fakeLoc();
  if (fake) return { pos: fake, real: true };
  if (!("geolocation" in navigator)) return fallback();
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ pos: { lat: p.coords.latitude, lng: p.coords.longitude }, real: true }),
      () => resolve(fallback()),
      { enableHighAccuracy: true, timeout: 6000, maximumAge: 30000 },
    );
  });
}

export async function reverseGeocode(p: LatLng): Promise<string> {
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=17&lat=${p.lat}&lon=${p.lng}`);
    const j = await r.json();
    const a = j.address || {};
    const line = [a.road || a.neighbourhood || a.suburb, a.suburb || a.city_district || a.city].filter(Boolean);
    return line.length ? [...new Set(line)].join(", ") : j.display_name?.split(",").slice(0, 2).join(",") || "Pinned location";
  } catch {
    return "Pinned location";
  }
}

export const haversineKm = (a: LatLng, b: LatLng) => {
  const r = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
};

export function beep() {
  try {
    const ctx = new (window.AudioContext || (window as any).webkitAudioContext)();
    [880, 1175].forEach((f, i) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = f;
      o.connect(g);
      g.connect(ctx.destination);
      g.gain.setValueAtTime(0.12, ctx.currentTime + i * 0.18);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + i * 0.18 + 0.16);
      o.start(ctx.currentTime + i * 0.18);
      o.stop(ctx.currentTime + i * 0.18 + 0.17);
    });
    navigator.vibrate?.([120, 60, 120]);
  } catch {
    /* audio blocked */
  }
}

export function poll(fn: () => Promise<void>, ms: number) {
  let stop = false;
  let busy = false;
  const tick = async () => {
    if (stop || busy || document.hidden) return;
    busy = true;
    try {
      await fn();
    } catch (e) {
      console.warn(e);
    } finally {
      busy = false;
    }
  };
  const id = setInterval(tick, ms);
  const onVisible = () => !document.hidden && tick();
  document.addEventListener("visibilitychange", onVisible);
  tick();
  return () => {
    stop = true;
    clearInterval(id);
    document.removeEventListener("visibilitychange", onVisible); // otherwise every stopped poll still fires when the tab returns
  };
}

/** Inline SVG icon from the shared sprite (public/icons.svg). */
export const icon = (name: string, cls = "") => `<svg class="i ${cls}" aria-hidden="true"><use href="icons.svg#${name}"/></svg>`;

export const stars = (rating: number) =>
  `<span class="stars" aria-label="${rating.toFixed(1)} out of 5">${icon("star")}</span>`;

/** Replace the contents of a sheet with a fade-in and a smooth height transition. */
export function setSheet(sheet: HTMLElement, html: string) {
  let inner = sheet.querySelector<HTMLElement>(":scope > .sheet-inner");
  if (!inner) {
    inner = document.createElement("div");
    inner.className = "sheet-inner";
    sheet.replaceChildren(inner);
  }
  const from = sheet.offsetHeight;
  inner.innerHTML = html;
  hydratePhotos(inner);
  inner.classList.remove("enter");
  void inner.offsetWidth;
  inner.classList.add("enter");
  if (!from || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const to = sheet.offsetHeight;
  if (Math.abs(to - from) < 4) return;
  sheet.style.overflow = "hidden";
  const anim = sheet.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration: 280, easing: "cubic-bezier(0.2, 0.7, 0.2, 1)" });
  anim.onfinish = anim.oncancel = () => (sheet.style.overflow = "");
}

/* ---- technician profile photos ---- */

const photos = new Map<string, Promise<string | null>>();

/** Fetches a technician's profile photo once and keeps it for the session. */
export function loadPhoto(userId: string): Promise<string | null> {
  let p = photos.get(userId);
  if (!p) {
    p = api<{ data_url: string }>("GET", `/workers/${userId}/photo`).then((r) => r.data_url, () => null);
    photos.set(userId, p);
  }
  return p;
}
export const forgetPhoto = (userId: string) => photos.delete(userId);

/** Turns every `[data-photo="<technician id>"]` element into that technician's picture (initials show until it loads). */
export function hydratePhotos(root: ParentNode = document) {
  root.querySelectorAll<HTMLElement>("[data-photo]").forEach((el) => {
    const id = el.dataset.photo!;
    if (el.dataset.done === id) return;
    el.dataset.done = id;
    void loadPhoto(id).then((url) => {
      if (!url) return;
      el.style.backgroundImage = `url("${url}")`;
      el.classList.add("has-img");
    });
  });
}

/** Downscales a chosen photo in the browser so uploads stay small on mobile data. */
export function photoToDataUrl(file: File, max = 640): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read that file"));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error("That image could not be opened"));
      img.onload = () => {
        const k = Math.min(1, max / Math.max(img.width, img.height));
        const c = document.createElement("canvas");
        c.width = Math.round(img.width * k);
        c.height = Math.round(img.height * k);
        c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
        resolve(c.toDataURL("image/jpeg", 0.8));
      };
      img.src = reader.result as string;
    };
    reader.readAsDataURL(file);
  });
}

/* ---- animated sheets, money, sign-out ---- */

/** A bottom sheet (centred on desktop) that springs up over a dimmed backdrop. */
export function openSheet(inner: string, cls = ""): { el: HTMLElement; close: () => void } {
  const ov = document.createElement("div");
  ov.className = "overlay";
  ov.innerHTML = `<div class="wd-card pop ${cls}" role="dialog" aria-modal="true">${inner}</div>`;
  document.body.appendChild(ov);
  const close = () => {
    if (ov.classList.contains("closing")) return;
    ov.classList.add("closing");
    setTimeout(() => ov.remove(), 210);
  };
  ov.addEventListener("click", (e) => e.target === ov && close());
  return { el: ov.querySelector<HTMLElement>(".wd-card")!, close };
}

export const PROVIDERS = ["MTN MoMo", "Airtel Money", "Zamtel Kwacha"];

export interface MoneySheetOpts {
  title: string;
  sub: string;
  cta: string;
  phone: string;
  amount?: number;
  max?: number;
  chips?: number[];
  /** Does the (simulated) transfer and returns the message to show. */
  onSubmit: (amount: number, provider: string, phone: string) => Promise<string>;
  onDone?: () => void;
}

/** Deposit / withdraw sheet: amount, mobile money provider and number. Used on both the customer and technician sides. */
export function moneySheet(o: MoneySheetOpts) {
  let provider = PROVIDERS[0];
  const { el, close } = openSheet(`<form>
    <h2>${esc(o.title)}</h2>
    <p class="small muted">${o.sub}</p>
    <div class="field"><label for="msAmount">Amount (K)</label><input id="msAmount" type="number" inputmode="decimal" min="10" ${o.max ? `max="${o.max}"` : ""} step="0.01" value="${o.amount ?? ""}" placeholder="0.00" required></div>
    ${o.chips ? `<div class="chips-row">${o.chips.map((n) => `<button type="button" class="chip-btn" data-amt="${n}">K${n}</button>`).join("")}</div>` : ""}
    <div class="providers" id="msProviders">${PROVIDERS.map((p) => `<button type="button" class="${p === provider ? "on" : ""}" data-p="${p}">${p}</button>`).join("")}</div>
    <div class="field"><label for="msPhone">Mobile money number</label><input id="msPhone" type="tel" inputmode="tel" value="${esc(o.phone)}" required></div>
    <button class="btn btn-primary btn-lg" id="msGo" type="submit">${esc(o.cta)}</button>
    <button class="link-btn block" id="msCancel" type="button" style="margin-top:10px">Cancel</button></form>`);
  const amount = $<HTMLInputElement>("#msAmount", el);
  el.querySelector("#msCancel")!.addEventListener("click", close);
  el.querySelectorAll<HTMLButtonElement>("[data-amt]").forEach((b) => b.addEventListener("click", () => (amount.value = b.dataset.amt!)));
  el.querySelectorAll<HTMLButtonElement>("#msProviders button").forEach((b) =>
    b.addEventListener("click", () => {
      provider = b.dataset.p!;
      el.querySelectorAll("#msProviders button").forEach((x) => x.classList.toggle("on", x === b));
    }),
  );
  el.querySelector("form")!.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $<HTMLButtonElement>("#msGo", el);
    btn.disabled = true;
    btn.innerHTML = `<span class="mini-spin"></span> Sending`;
    try {
      await new Promise((r) => setTimeout(r, 1100));
      const msg = await o.onSubmit(Number(amount.value), provider, $<HTMLInputElement>("#msPhone", el).value);
      close();
      toast(msg, "success");
      o.onDone?.();
    } catch (ex) {
      toast((ex as Error).message, "error");
      btn.disabled = false;
      btn.textContent = o.cta;
    }
  });
  amount.focus({ preventScroll: true });
}

/** Counts a money figure up from zero, so balances feel alive instead of just appearing. */
export function countUp(el: HTMLElement, to: number, ms = 800) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches || to === 0) {
    el.textContent = money(to);
    return;
  }
  const t0 = performance.now();
  const step = (t: number) => {
    const k = Math.min(1, (t - t0) / ms);
    el.textContent = money(to * (1 - Math.pow(1 - k, 3)));
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/** Full-screen goodbye: the wrench spins in, a bar fills, then we leave. */
function goodbye(message: string, to?: string) {
  const bye = document.createElement("div");
  bye.className = "goodbye";
  bye.innerHTML = `<span class="logo-mark">${icon("wrench")}</span><h2>${esc(message)}</h2><div class="bye-bar"><i></i></div>`;
  document.body.appendChild(bye);
  setTimeout(() => logout(to), matchMedia("(prefers-reduced-motion: reduce)").matches ? 300 : 1500);
}

/** Sign-out: a confirmation sheet, then a short goodbye animation before leaving. */
export function confirmSignOut(name: string) {
  if (document.getElementById("signoutSheet")) return;
  const first = (name || "").split(" ")[0] || "there";
  const { el, close } = openSheet(
    `<div class="so-ic">${icon("log-out")}</div><h2>Sign out, ${esc(first)}?</h2>
    <p class="small muted" style="margin:4px 0 18px">You'll sign back in with your phone number and the verification code.</p>
    <button class="btn btn-primary btn-lg" id="soYes">Sign out</button>
    <button class="btn btn-secondary btn-lg" id="soNo" style="margin-top:10px">Stay signed in</button>`,
    "signout",
  );
  el.parentElement!.id = "signoutSheet";
  el.querySelector("#soNo")!.addEventListener("click", close);
  el.querySelector("#soYes")!.addEventListener("click", () => goodbye(`See you soon, ${first}`));
}

const IDLE_WARN_AFTER = 15 * 60_000;
const IDLE_GRACE = 60_000;

/**
 * Signs the person out after 15 minutes without touching the app (with a 60 s "still there?" warning first).
 * `busy` exempts people who are working: a technician who is online or on a job, a customer with a live request.
 */
export function watchIdle(busy: () => boolean, name: () => string) {
  busyFn = busy;
  let warning = false;
  const leave = () => goodbye("Signed out for your security", "login.html?expired=1");
  const warn = () => {
    warning = true;
    let left = IDLE_GRACE / 1000;
    const { el, close } = openSheet(
      `<div class="so-ic">${icon("clock")}</div><h2>Still there, ${esc((name() || "").split(" ")[0] || "friend")}?</h2>
      <p class="small muted" style="margin:4px 0 18px">For your security we'll sign you out in <b id="idleLeft">${left}</b> seconds because there's been no activity.</p>
      <button class="btn btn-primary btn-lg" id="idleStay">I'm still here</button>`,
      "signout",
    );
    const timer = setInterval(() => {
      left--;
      const n = el.querySelector("#idleLeft");
      if (n) n.textContent = String(Math.max(0, left));
      if (left <= 0) {
        clearInterval(timer);
        leave();
      }
    }, 1000);
    el.querySelector("#idleStay")!.addEventListener("click", () => {
      clearInterval(timer);
      lastActive = Date.now();
      warning = false;
      close();
      void api("GET", "/me").catch(() => undefined); // renews the session straight away
    });
  };
  const check = () => {
    if (busy()) {
      lastActive = Date.now();
      return;
    }
    const idle = Date.now() - lastActive;
    if (idle > IDLE_WARN_AFTER + IDLE_GRACE) leave(); // the device slept through the warning
    else if (idle > IDLE_WARN_AFTER && !warning) warn();
  };
  setInterval(check, 5000);
  document.addEventListener("visibilitychange", () => !document.hidden && check());
}
