/** Spoken guidance using the browser's built-in speech synthesis (works in the installed PWA, no API key). */

const KEY = "qf_voice";
const synth: SpeechSynthesis | null = "speechSynthesis" in window ? window.speechSynthesis : null;

export const voiceSupported = !!synth;

let enabled = (() => {
  try {
    return localStorage.getItem(KEY) !== "off";
  } catch {
    return true;
  }
})();
let blocked = false;
let voice: SpeechSynthesisVoice | undefined;
let current: SpeechSynthesisUtterance | null = null;
const queue: { text: string; resolve: () => void }[] = [];
const listeners = new Set<() => void>();

const notify = () => listeners.forEach((fn) => fn());
export const onVoiceChange = (fn: () => void) => void listeners.add(fn);
export const voiceEnabled = () => enabled && voiceSupported;
export const voiceBlocked = () => blocked;

/** Prefer a natural-sounding female English voice; names differ per platform. */
const PREFERRED: RegExp[] = [
  /google uk english female/i,
  /(microsoft )?(aria|jenny|libby|sonia|hazel|zira|susan)/i,
  /(samantha|karen|moira|tessa|serena|kate|fiona|allison|ava|victoria)/i,
  /google us english/i,
  /female|woman/i,
];

function pickVoice() {
  if (!synth) return;
  const english = synth.getVoices().filter((v) => /^en([-_]|$)/i.test(v.lang));
  for (const re of PREFERRED) {
    const hit = english.find((v) => re.test(v.name));
    if (hit) return void (voice = hit);
  }
  voice = english[0];
}
if (synth) {
  pickVoice();
  synth.addEventListener?.("voiceschanged", pickVoice);
}

function pump() {
  if (!synth || !enabled || current) return;
  const item = queue.shift();
  if (!item) return;
  const u = new SpeechSynthesisUtterance(item.text);
  if (voice) {
    u.voice = voice;
    u.lang = voice.lang;
  } else u.lang = "en-GB";
  u.rate = 0.98;
  u.pitch = 1.05;
  current = u;
  // Some engines never fire onend (no voices installed, tab backgrounded), so never let the queue stall.
  const watchdog = window.setTimeout(() => done(), 4000 + item.text.length * 90);
  const done = () => {
    if (current !== u) return;
    clearTimeout(watchdog);
    current = null;
    item.resolve();
    pump();
  };
  u.onend = done;
  u.onerror = (e) => {
    if (e.error === "not-allowed") {
      blocked = true;
      notify();
    }
    done();
  };
  synth.speak(u);
}

function clear() {
  queue.splice(0).forEach((q) => q.resolve());
  current = null;
  synth?.cancel();
}

/** Speak a phrase after anything already queued. `interrupt` drops the queue and speaks immediately. */
export function say(text: string, opts: { interrupt?: boolean } = {}): Promise<void> {
  if (!synth || !enabled) return Promise.resolve();
  if (opts.interrupt) clear();
  return new Promise((resolve) => {
    queue.push({ text, resolve });
    pump();
  });
}

/** Call inside a click handler so browsers allow speech afterwards. */
export function primeVoice() {
  if (!synth) return;
  try {
    synth.speak(new SpeechSynthesisUtterance(""));
    blocked = false;
    notify();
  } catch {
    /* unsupported */
  }
}

export function stopVoice() {
  clear();
}

export function setVoiceEnabled(on: boolean) {
  enabled = on;
  try {
    localStorage.setItem(KEY, on ? "on" : "off");
  } catch {
    /* storage unavailable */
  }
  if (!on) clear();
  else primeVoice();
  notify();
}
