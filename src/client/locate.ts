import type { LatLng } from "../../shared/types";
import { esc, icon, toast } from "./lib";

/**
 * The device's location, built to survive the ways phones and browsers hold it back:
 * - One shared GPS watch per page, so the browser is asked once instead of every time a screen needs a position.
 * - A slow GPS fix (indoors, weak signal) falls back to a quick network fix, then to the last position this phone
 *   reported in the past 20 minutes, instead of failing.
 * - "Blocked" is told apart from "couldn't get a fix", so the screen can say exactly how to unblock it on this browser
 *   (Chrome blocks a site after its prompt is dismissed a few times; Safari after "Don't Allow").
 * - Requests that never answer (a permission prompt left open) time out instead of hanging the page.
 * - The watch restarts when the page returns to the foreground (iOS can quietly stop it) and as soon as location is
 *   allowed in the browser settings, so nobody has to reload.
 */

export type LocFail = "denied" | "unavailable" | "insecure" | "unsupported";
export type Fix = { ok: true; pos: LatLng; accuracy: number; stale: boolean } | { ok: false; fail: LocFail };

const LAST = "qf_lastpos";
/** A watch fix this recent answers a request straight away. */
const FRESH_MS = 30_000;
/** A remembered position this recent stands in when the GPS can't get a fix. */
const LAST_KNOWN_MS = 20 * 60_000;
/** Worse than this (metres) means the phone is only sharing its approximate location. */
const COARSE_M = 1500;

type Last = { pos: LatLng; at: number; accuracy: number };
let last: Last | null = readLast();
let savedAt = 0;

function readLast(): Last | null {
  try {
    const v = JSON.parse(localStorage.getItem(LAST) || "null") as Last | null;
    return v && Number.isFinite(v.pos?.lat) && Number.isFinite(v.pos?.lng) ? v : null;
  } catch {
    return null;
  }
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

const supported = () => window.isSecureContext && "geolocation" in navigator;
const isDenied = (e: unknown) => (e as GeolocationPositionError)?.code === 1;

let warnedCoarse = false;
function record(p: GeolocationPosition): Last {
  const fix = { pos: { lat: p.coords.latitude, lng: p.coords.longitude }, at: Date.now(), accuracy: p.coords.accuracy || 0 };
  last = fix;
  if (fix.at - savedAt > 10_000) {
    savedAt = fix.at;
    try {
      localStorage.setItem(LAST, JSON.stringify(fix));
    } catch {
      /* storage unavailable */
    }
  }
  if (fix.accuracy > COARSE_M && !warnedCoarse) {
    warnedCoarse = true;
    toast("Your phone is only sharing an approximate location. Turn on Precise Location for this browser so technicians can find you.", "info");
  }
  return fix;
}

/** One getCurrentPosition, with an outer timeout: some browsers never answer while their permission prompt is open. */
function once(opts: PositionOptions, outerMs: number): Promise<GeolocationPosition> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("no answer")), outerMs);
    navigator.geolocation.getCurrentPosition(
      (p) => (clearTimeout(t), resolve(p)),
      (e) => (clearTimeout(t), reject(e)),
      opts,
    );
  });
}

/** The device's position right now, or why it can't be had. */
export async function getPosition(): Promise<Fix> {
  const fake = fakeLoc();
  if (fake) return { ok: true, pos: fake, accuracy: 5, stale: false };
  if (!window.isSecureContext) return { ok: false, fail: "insecure" };
  if (!("geolocation" in navigator)) return { ok: false, fail: "unsupported" };
  if (last && Date.now() - last.at < FRESH_MS) return { ok: true, pos: last.pos, accuracy: last.accuracy, stale: false };
  ensureWatch();
  // Precise first; if the GPS is slow (indoors) take a quick network fix; a refusal stops straight away.
  const attempts: [PositionOptions, number][] = [
    [{ enableHighAccuracy: true, timeout: 10_000, maximumAge: 60_000 }, 30_000],
    [{ enableHighAccuracy: false, timeout: 8_000, maximumAge: 5 * 60_000 }, 12_000],
  ];
  for (const [opts, outer] of attempts) {
    try {
      const f = record(await once(opts, outer));
      return { ok: true, pos: f.pos, accuracy: f.accuracy, stale: false };
    } catch (e) {
      if (isDenied(e)) return { ok: false, fail: "denied" };
    }
  }
  // The watch may have caught a fix meanwhile; otherwise the last place this phone reported, if it was recent.
  if (last && Date.now() - last.at < LAST_KNOWN_MS) return { ok: true, pos: last.pos, accuracy: last.accuracy, stale: true };
  return { ok: false, fail: "unavailable" };
}

/* ---- the shared watch ---- */

type Listener = (p: LatLng) => void;
const listeners = new Set<Listener>();
let watchId: number | null = null;

function ensureWatch() {
  if (watchId !== null || fakeLoc() || !supported()) return;
  watchId = navigator.geolocation.watchPosition(
    (p) => {
      const f = record(p);
      listeners.forEach((fn) => fn(f.pos));
    },
    (e) => {
      // A refusal ends the watch for good; it restarts when location is allowed again (see below). Other errors
      // (a missed fix, a timeout) are temporary and the watch carries on.
      if (isDenied(e)) stopWatch();
    },
    { enableHighAccuracy: true, maximumAge: 5000 },
  );
}

function stopWatch() {
  if (watchId !== null) navigator.geolocation.clearWatch(watchId);
  watchId = null;
}

function restartWatch() {
  stopWatch();
  ensureWatch();
}

/** Follows the device's real position. Returns a stop function. */
export function watchDevicePosition(cb: Listener): () => void {
  listeners.add(cb);
  ensureWatch();
  return () => void listeners.delete(cb);
}

const allowed = new Set<() => void>();
/** Called when the person allows location in the browser settings while the page is open. */
export const onLocationAllowed = (fn: () => void) => void allowed.add(fn);

if (supported()) {
  document.addEventListener("visibilitychange", () => {
    // Back from the background or a locked screen: iOS may have stopped the watch without saying so.
    if (!document.hidden && listeners.size && (!last || Date.now() - last.at > 20_000)) restartWatch();
  });
  navigator.permissions
    ?.query({ name: "geolocation" as PermissionName })
    .then((status) => {
      status.onchange = () => {
        if (status.state !== "granted") return;
        restartWatch();
        allowed.forEach((fn) => fn());
      };
    })
    .catch(() => undefined);
}

/* ---- telling people how to unblock it ---- */

const ua = navigator.userAgent;
const isIOS = /iphone|ipad|ipod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const isAndroid = /android/i.test(ua);
const isIOSChrome = isIOS && /crios/i.test(ua);
const standalone = () => matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;

const steps = (items: string[]) => `<ol class="loc-steps">${items.map((s) => `<li>${s}</li>`).join("")}</ol>`;

function unblockSteps(): string {
  if (isIOS) {
    const app = isIOSChrome ? "Chrome" : "Safari Websites";
    return steps([
      "Open <b>Settings › Privacy &amp; Security › Location Services</b> and make sure it is <b>On</b>.",
      `In that list open <b>${app}</b>, choose <b>While Using the App</b> and turn on <b>Precise Location</b>.`,
      isIOSChrome || standalone()
        ? "Come back here and tap <b>Try again</b>. If nothing happens, close and reopen QuickFix, then tap <b>Allow</b>."
        : "Come back here, tap <b>aA</b> in the address bar › <b>Website Settings</b> › <b>Location</b> › <b>Allow</b>, then tap <b>Try again</b>.",
    ]);
  }
  if (isAndroid) {
    return steps([
      "Swipe down from the top of the screen and turn <b>Location</b> on.",
      standalone()
        ? "Open <b>Chrome › ⋮ › Settings › Site settings › Location</b>, find QuickFix and choose <b>Allow</b>."
        : "Tap the icon to the left of the web address › <b>Permissions</b> › <b>Location</b> › <b>Allow</b>. If you see <b>Reset permissions</b>, tap it, then reload and choose <b>Allow</b>.",
      "If it still won't work: phone <b>Settings › Apps › Chrome › Permissions › Location</b> › <b>Allow only while using the app</b>, with <b>Use precise location</b> on.",
    ]);
  }
  return steps([
    "Click the icon to the left of the web address › <b>Site settings</b> (or <b>Permissions</b>) › <b>Location</b> › <b>Allow</b>.",
    "On Windows, also check <b>Settings › Privacy &amp; security › Location</b> is on; on a Mac, <b>System Settings › Privacy &amp; Security › Location Services</b>.",
    "Reload this page.",
  ]);
}

/** A title, explanation and steps for a location failure, as HTML for a sheet. */
export function locationHelpHtml(fail: LocFail, purpose: string): string {
  const badge = (tone: string) => `<div class="icon-badge ${tone}">${icon("pin")}</div>`;
  switch (fail) {
    case "insecure":
      return `${badge("red")}<h2>Open the secure link</h2>
        <p class="sub">Phones only share location with secure websites. Open QuickFix from its <b>https://</b> address.</p>`;
    case "unsupported":
      return `${badge("red")}<h2>Location isn't available</h2>
        <p class="sub">This browser can't share your location. Open QuickFix in Chrome or Safari.</p>`;
    case "unavailable":
      return `${badge("amber")}<h2>Can't find your location</h2>
        <p class="sub">${esc(purpose)} Your phone couldn't get a fix just now.</p>
        ${steps([
          isIOS ? "Check <b>Settings › Privacy &amp; Security › Location Services</b> is <b>On</b>." : "Swipe down from the top of the screen and make sure <b>Location</b> is on.",
          "Move near a window or step outside for a moment, then tap <b>Try again</b>.",
        ])}`;
    case "denied":
      return `${badge("amber")}<h2>Location is blocked</h2>
        <p class="sub">${esc(purpose)} Your browser is blocking location for QuickFix. To allow it:</p>${unblockSteps()}`;
  }
}
