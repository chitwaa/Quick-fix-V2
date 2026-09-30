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
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: any = {};
  try {
    json = await res.json();
  } catch {
    /* non-json */
  }
  if (res.status === 401 && token) logout(`login.html?role=${getUser()?.role ?? "customer"}`);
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

export async function getPosition(): Promise<{ pos: LatLng; real: boolean }> {
  const fallback = () => ({
    pos: { lat: LUSAKA.lat + (Math.random() - 0.5) * 0.01, lng: LUSAKA.lng + (Math.random() - 0.5) * 0.01 },
    real: false,
  });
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
  document.addEventListener("visibilitychange", () => !document.hidden && tick());
  tick();
  return () => {
    stop = true;
    clearInterval(id);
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
