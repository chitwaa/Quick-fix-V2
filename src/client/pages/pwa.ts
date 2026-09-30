import { icon, toast } from "../lib";

interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

const DISMISS_KEY = "qf_install_dismissed";
const DISMISS_DAYS = 7;

const isStandalone = () => matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent) && !("MSStream" in window);
const isSafari = () => /safari/i.test(navigator.userAgent) && !/crios|fxios|edgios/i.test(navigator.userAgent);

function recentlyDismissed(): boolean {
  try {
    const t = Number(localStorage.getItem(DISMISS_KEY));
    return !!t && Date.now() - t < DISMISS_DAYS * 86_400_000;
  } catch {
    return false;
  }
}

function remember() {
  try {
    localStorage.setItem(DISMISS_KEY, String(Date.now()));
  } catch {
    /* storage unavailable */
  }
}

/* ---------------------------------------------------------- service worker */

if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
  const hadController = !!navigator.serviceWorker.controller;
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch((e) => console.warn("Service worker failed", e));
  });
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (hadController) toast("QuickFix was updated. Refresh for the latest version.");
  });
}

/* ------------------------------------------------------------ install card */

let card: HTMLElement | null = null;
let deferred: InstallPromptEvent | null = null;

function hideCard() {
  card?.classList.remove("show");
  const el = card;
  card = null;
  setTimeout(() => el?.remove(), 350);
}

function showCard(kind: "prompt" | "ios") {
  if (card || isStandalone() || recentlyDismissed()) return;
  card = document.createElement("div");
  card.className = "install-card";
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-label", "Install QuickFix");
  card.innerHTML = `
    <span class="logo-mark">${icon("wrench")}</span>
    <div class="grow">
      <strong>Install QuickFix</strong>
      <p>${
        kind === "ios"
          ? `Tap <b>Share</b>, then <b>Add to Home Screen</b> for one-tap access.`
          : "Add it to your home screen for one-tap access and offline start-up."
      }</p>
    </div>
    ${kind === "prompt" ? `<button class="btn btn-primary btn-sm" data-act="install">Install</button>` : ""}
    <button class="icon-close" data-act="close" aria-label="Dismiss">${icon("x")}</button>`;
  document.body.appendChild(card);
  requestAnimationFrame(() => card?.classList.add("show"));

  card.addEventListener("click", async (e) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
    if (act === "close") {
      remember();
      hideCard();
    } else if (act === "install" && deferred) {
      await deferred.prompt();
      const { outcome } = await deferred.userChoice;
      deferred = null;
      if (outcome === "dismissed") remember();
      hideCard();
    }
  });
}

window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferred = e as InstallPromptEvent;
  setTimeout(() => showCard("prompt"), 3500);
});

window.addEventListener("appinstalled", () => {
  deferred = null;
  hideCard();
  toast("QuickFix installed", "success");
});

if (isIos() && isSafari() && !isStandalone()) setTimeout(() => showCard("ios"), 5000);

/* ---------------------------------------------------------- offline banner */

let banner: HTMLElement | null = null;

function setOnline(online: boolean) {
  if (!online && !banner) {
    banner = document.createElement("div");
    banner.className = "net-banner";
    banner.setAttribute("role", "status");
    banner.textContent = "You're offline. Reconnecting when your connection returns.";
    document.body.appendChild(banner);
    requestAnimationFrame(() => banner?.classList.add("show"));
  } else if (online && banner) {
    const el = banner;
    banner = null;
    el.textContent = "Back online";
    el.classList.add("ok");
    setTimeout(() => {
      el.classList.remove("show");
      setTimeout(() => el.remove(), 350);
    }, 1400);
  }
}

window.addEventListener("offline", () => setOnline(false));
window.addEventListener("online", () => setOnline(true));
if (!navigator.onLine) setOnline(false);
