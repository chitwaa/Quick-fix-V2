import { $, api, getUser, setSession, toast, type SessionUser } from "../lib";

const params = new URLSearchParams(location.search);
const isAdmin = params.get("role") === "admin";
let wantRole: "customer" | "worker" = params.get("role") === "worker" ? "worker" : "customer";
const home = (role: string) => (role === "worker" ? "worker.html" : role === "admin" ? "admin.html" : "customer.html");

if (params.get("expired")) toast("You were signed out after a period of inactivity. Please sign in again.", "info");

const phoneForm = $<HTMLFormElement>("#phoneForm");
const otpForm = $<HTMLFormElement>("#otpForm");
const nameForm = $<HTMLFormElement>("#nameForm");
const adminForm = $<HTMLFormElement>("#adminForm");
const phoneInput = $<HTMLInputElement>("#phone");
const boxes = Array.from(document.querySelectorAll<HTMLInputElement>("#otpBoxes input"));
const LEN = boxes.length;

let phone = "";
let name = ""; // set while creating a new account
let isNew = false;

function show(step: HTMLElement) {
  [phoneForm, otpForm, nameForm, adminForm].forEach((f) => (f.hidden = f !== step));
}

const pretty = (p: string) => p.replace(/^(\+260)(\d{2})(\d{3})(\d{4})$/, "$1 $2 $3 $4");

function clearBoxes() {
  boxes.forEach((b) => {
    b.value = "";
    b.classList.remove("filled");
  });
}

/* Customer / Technician switch */
const seg = $("#roleSeg");
function paintRole() {
  seg.querySelectorAll<HTMLButtonElement>("button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.role === wantRole)));
}
seg.addEventListener("click", (e) => {
  const b = (e.target as Element).closest<HTMLButtonElement>("button[data-role]");
  if (!b) return;
  wantRole = b.dataset.role as typeof wantRole;
  paintRole();
});
paintRole();

// Never bounce the visitor away: they may want a different account. An existing session is only offered as a link.
const existing = getUser();
if (existing) {
  const link = $<HTMLAnchorElement>("#continueAs");
  link.href = home(existing.role);
  link.textContent = `Continue as ${existing.full_name || existing.phone || existing.role}`;
  link.hidden = false;
}

/* Admins: email + password only */
if (isAdmin) {
  show(adminForm);
  $<HTMLInputElement>("#adminEmail").focus();
}
adminForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = $("#adminErr");
  err.hidden = true;
  try {
    const r = await api<{ token: string; user: SessionUser }>("POST", "/auth/admin-login", {
      email: $<HTMLInputElement>("#adminEmail").value,
      password: $<HTMLInputElement>("#adminPass").value,
    });
    setSession(r.token, r.user);
    location.href = "admin.html";
  } catch (ex) {
    err.textContent = (ex as Error).message;
    err.hidden = false;
  }
});

function askCode() {
  $("#sentTo").textContent = pretty(phone);
  $("#codeTitle").textContent = isNew ? "Verify your number" : "Enter the code";
  clearBoxes();
  $("#otpErr").textContent = "";
  show(otpForm);
  boxes[0].focus();
}

/* 1. phone number: existing account -> code, new number -> name first */
phoneForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = $("#phoneErr");
  err.hidden = true;
  const btn = $<HTMLButtonElement>("#sendBtn");
  btn.disabled = true;
  try {
    const r = await api<{ phone: string; exists: boolean }>("POST", "/auth/lookup", { phone: phoneInput.value });
    phone = r.phone;
    isNew = !r.exists;
    if (isNew) {
      $("#signupAs").textContent = `Signing up as a ${wantRole === "worker" ? "technician" : "customer"} with ${pretty(phone)}`;
      show(nameForm);
      $<HTMLInputElement>("#fullName").focus();
    } else askCode();
  } catch (ex) {
    err.textContent = (ex as Error).message;
    err.hidden = false;
  } finally {
    btn.disabled = false;
  }
});

nameForm.addEventListener("submit", (e) => {
  e.preventDefault();
  name = $<HTMLInputElement>("#fullName").value.trim();
  if (name.length < 2) {
    const err = $("#nameErr");
    err.textContent = "Please enter your name";
    err.hidden = false;
    return;
  }
  askCode();
});

const back = () => show(phoneForm);
$("#changeBtn").addEventListener("click", back);
$("#changeBtn2").addEventListener("click", back);

/* 2. the code (demo: always 123456). Signs in, or creates the account tied to this number. */

/** Puts digits into the boxes from box `i` on, then moves to the next empty box (or submits once all are filled). */
function fillFrom(i: number, digits: string) {
  for (let j = 0; j < digits.length && i + j < LEN; j++) boxes[i + j].value = digits[j];
  boxes.forEach((x) => x.classList.toggle("filled", !!x.value));
  if (boxes.every((x) => x.value)) return void otpForm.requestSubmit();
  (boxes.find((x, j) => j >= i && !x.value) ?? boxes[Math.min(LEN - 1, i + digits.length)]).focus();
}

boxes.forEach((b, i) => {
  b.addEventListener("input", (e) => {
    // One typed digit replaces what was in the box. Several at once (typed fast, pasted, or the keyboard's
    // suggested code) are spread across the boxes.
    const typed = (e as InputEvent).data;
    const digits = (typed && typed.length === 1 ? typed : b.value).replace(/\D/g, "");
    b.value = "";
    if (!digits) return void b.classList.remove("filled");
    fillFrom(i, digits);
  });
  b.addEventListener("keydown", (e) => {
    if (e.key === "Backspace" && !b.value && boxes[i - 1]) boxes[i - 1].focus();
  });
  b.addEventListener("paste", (e) => {
    const t = (e.clipboardData?.getData("text") || "").replace(/\D/g, "").slice(0, LEN);
    if (!t) return;
    e.preventDefault();
    boxes.forEach((x) => (x.value = ""));
    fillFrom(0, t);
  });
});

otpForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const code = boxes.map((b) => b.value).join("");
  const err = $("#otpErr");
  err.textContent = "";
  if (code.length < LEN) return void (err.textContent = `Enter all ${LEN} digits`);
  const btn = $<HTMLButtonElement>("#verifyBtn");
  btn.disabled = true;
  try {
    const r = isNew
      ? await api<{ token: string; user: SessionUser }>("POST", "/auth/register", { phone, name, role: wantRole, code })
      : await api<{ token: string; user: SessionUser }>("POST", "/auth/login", { phone, code });
    finish(r.token, r.user);
  } catch (ex) {
    err.textContent = (ex as Error).message;
    clearBoxes();
    boxes[0].focus();
  } finally {
    btn.disabled = false;
  }
});

function finish(token: string, user: SessionUser) {
  setSession(token, user);
  if (user.role !== wantRole) {
    toast(`This number is registered as a ${user.role}. Taking you to your account.`);
    setTimeout(() => (location.href = home(user.role)), 1400);
  } else location.href = home(user.role);
}
