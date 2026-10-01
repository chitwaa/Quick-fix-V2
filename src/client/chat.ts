import { api, beep, esc, getUser, icon, poll, toast } from "./lib";

/**
 * In-app chat between the customer and the technician on a job. Both apps show the same message button
 * (`chatButton`), keep it pointed at the current job (`chatSync`) and get a full-screen thread on tap.
 */
interface Msg {
  id: string;
  text: string;
  at: number;
  mine: boolean;
}

let ctx: { jobId: string; title: string } | null = null;
let panel: HTMLElement | null = null;
let stopChatPoll: (() => void) | null = null;
const known = new Map<string, number>();

const seenKey = (id: string) => `qf_seen_${getUser()?.id ?? ""}_${id}`;
function getSeen(id: string): number {
  try {
    return Number(localStorage.getItem(seenKey(id)) || 0);
  } catch {
    return 0;
  }
}
function setSeen(id: string, n: number) {
  try {
    localStorage.setItem(seenKey(id), String(n));
  } catch {
    /* storage unavailable */
  }
}

export const chatButton = () => `<button class="icon-btn chat-btn" data-chat type="button" aria-label="Message">${icon("message")}<i class="dot-badge" hidden></i></button>`;

/** Call on every refresh of the job: points the button at this job, updates its unread badge and alerts on new messages. */
export function chatSync(job: { id: string; chat_count: number }, title: string) {
  ctx = { jobId: job.id, title };
  const unread = panel ? 0 : Math.max(0, job.chat_count - getSeen(job.id));
  document.querySelectorAll<HTMLElement>("[data-chat] .dot-badge").forEach((b) => {
    b.hidden = unread === 0;
    b.textContent = String(unread);
  });
  const before = known.get(job.id);
  known.set(job.id, job.chat_count);
  if (before !== undefined && job.chat_count > before && !panel) {
    beep();
    toast(`New message from ${title.split(" ")[0]}`);
  }
}

export function chatReset() {
  ctx = null;
  closeChat();
}

document.addEventListener("click", (e) => {
  if ((e.target as Element).closest?.("[data-chat]")) openChat();
});

function closeChat() {
  stopChatPoll?.(); // a finished job must not leave the thread polling in the background
  stopChatPoll = null;
  panel?.remove();
  panel = null;
}

function openChat() {
  if (!ctx || panel) return;
  const { jobId, title } = ctx;
  const el = document.createElement("div");
  el.className = "chat";
  el.innerHTML = `<header class="chat-head"><button type="button" class="icon-btn" data-back aria-label="Back">${icon("arrow-left")}</button><b>${esc(title)}</b></header>
    <div class="chat-note">Phone numbers and contact details are hidden. Keep everything on QuickFix.</div>
    <div class="chat-list" aria-live="polite"><p class="chat-empty">Say hello to ${esc(title.split(" ")[0])}.</p></div>
    <form class="chat-form"><input maxlength="500" placeholder="Message" autocomplete="off" aria-label="Message"><button type="submit" class="chat-send" aria-label="Send">${icon("arrow-up")}</button></form>`;
  document.body.appendChild(el);
  panel = el;

  const list = el.querySelector<HTMLElement>(".chat-list")!;
  const input = el.querySelector<HTMLInputElement>("input")!;
  let last = 0;
  let theirs = 0;
  const shown = new Set<string>();

  const add = (m: Msg) => {
    if (shown.has(m.id)) return;
    shown.add(m.id);
    list.querySelector(".chat-empty")?.remove();
    const stick = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    const b = document.createElement("div");
    b.className = `bubble ${m.mine ? "me" : "them"}`;
    b.innerHTML = `${esc(m.text)}<small>${new Date(m.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</small>`;
    list.appendChild(b);
    if (!m.mine) theirs++;
    last = Math.max(last, m.at);
    if (stick || m.mine) list.scrollTop = list.scrollHeight;
  };

  stopChatPoll = poll(async () => {
    const r = await api<{ messages: Msg[] }>("GET", `/jobs/${jobId}/messages?after=${last}`);
    r.messages.forEach(add);
    setSeen(jobId, theirs);
    known.set(jobId, Math.max(known.get(jobId) ?? 0, theirs));
  }, 2000);

  const close = () => closeChat();
  el.querySelector("[data-back]")!.addEventListener("click", close);
  el.querySelector("form")!.addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    try {
      const r = await api<{ message: Msg }>("POST", `/jobs/${jobId}/messages`, { text });
      add(r.message);
    } catch (ex) {
      input.value = text;
      toast((ex as Error).message, "error");
    }
    input.focus();
  });
  input.focus();
}
