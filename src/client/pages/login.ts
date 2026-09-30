import { $, api, getUser, setSession, toast, type SessionUser } from "../lib";

const params = new URLSearchParams(location.search);
const isAdmin = params.get("role") === "admin";
const wantRole = params.get("role") === "worker" ? "worker" : "customer";
const home = (role: string) => (role === "worker" ? "worker.html" : role === "admin" ? "admin.html" : "customer.html");

// Never bounce the visitor away: they may want a different account. An existing session is only offered as a link.
const existing = getUser();
if (existing) {
  const link = $<HTMLAnchorElement>("#continueAs");
  link.href = home(existing.role);
  link.textContent = `Continue as ${existing.full_name || existing.phone || existing.role}`;
  link.hidden = false;
}

if (wantRole === "worker") $("#phoneTitle").textContent = "Technician sign in";

const phoneForm = $<HTMLFormElement>("#phoneForm");
const otpForm = $<HTMLFormElement>("#otpForm");
const nameForm = $<HTMLFormElement>("#nameForm");
const reveal = $("#codeReveal");
const adminForm = $<HTMLFormElement>("#adminForm");
const phoneInput = $<HTMLInputElement>("#phone");
const boxes = Array.from(document.querySelectorAll<HTMLInputElement>("#otpBoxes input"));
const LEN = boxes.length;

let phone = "";
let session: { token: string; user: SessionUser } | null = null;
let loginCode = "";

function show(step: HTMLElement) {
  [phoneForm, otpForm, nameForm, reveal, adminForm].forEach((f) => (f.hidden = f !== step));
}

const pretty = (p: string) => p.replace(/^(\+260)(\d{2})(\d{3})(\d{4})$/, "$1 $2 $3 $4");

function clearBoxes() {
  boxes.forEach((b) => {
    b.value = "";
    b.classList.remove("filled");
  });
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

/* 1. phone number: decides between "sign in" and "create account" */
phoneForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = $("#phoneErr");
  err.hidden = true;
  const btn = $<HTMLButtonElement>("#sendBtn");
  btn.disabled = true;
  try {
    const r = await api<{ phone: string; exists: boolean; name?: string }>("POST", "/auth/lookup", { phone: phoneInput.value });
    phone = r.phone;
    if (r.exists) {
      $("#codeTitle").textContent = r.name ? `Welcome back, ${r.name}` : "Enter your code";
      clearBoxes();
      show(otpForm);
      boxes[0].focus();
    } else {
      $("#newPhone").textContent = pretty(phone);
      show(nameForm);
      $<HTMLInputElement>("#fullName").focus();
    }
  } catch (ex) {
    err.textContent = (ex as Error).message;
    err.hidden = false;
  } finally {
    btn.disabled = false;
  }
});

const back = () => show(phoneForm);
$("#changeBtn").addEventListener("click", back);
$("#changeBtn2").addEventListener("click", back);

/* 2a. existing account: the same code every time */
boxes.forEach((b, i) => {
  b.addEventListener("input", () => {
    b.value = b.value.replace(/\D/g, "").slice(-1);
    b.classList.toggle("filled", !!b.value);
    if (b.value && boxes[i + 1]) boxes[i + 1].focus();
    if (boxes.every((x) => x.value)) otpForm.requestSubmit();
  });
  b.addEventListener("keydown", (e) => {
    if (e.key === "Backspace" && !b.value && boxes[i - 1]) boxes[i - 1].focus();
  });
  b.addEventListener("paste", (e) => {
    const t = (e.clipboardData?.getData("text") || "").replace(/\D/g, "").slice(0, LEN);
    if (!t) return;
    e.preventDefault();
    boxes.forEach((x, j) => {
      x.value = t[j] || "";
      x.classList.toggle("filled", !!x.value);
    });
    if (t.length === LEN) otpForm.requestSubmit();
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
    const r = await api<{ token: string; user: SessionUser }>("POST", "/auth/login", { phone, code });
    finish(r.token, r.user);
  } catch (ex) {
    err.textContent = (ex as Error).message;
    clearBoxes();
    boxes[0].focus();
  } finally {
    btn.disabled = false;
  }
});

/* 2b. new account: pick a name, get a permanent code, shown once */
nameForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = $("#nameErr");
  err.hidden = true;
  try {
    const r = await api<{ token: string; user: SessionUser; login_code: string }>("POST", "/auth/register", {
      phone,
      name: $<HTMLInputElement>("#fullName").value,
      role: wantRole,
    });
    session = r;
    loginCode = r.login_code;
    $("#revealCode").textContent = loginCode;
    show(reveal);
  } catch (ex) {
    err.textContent = (ex as Error).message;
    err.hidden = false;
  }
});

$("#copyBtn").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(loginCode);
    toast("Code copied", "success");
  } catch {
    toast("Select the code and copy it", "info");
  }
});
$("#savedBtn").addEventListener("click", () => session && finish(session.token, session.user));

function finish(token: string, user: SessionUser) {
  setSession(token, user);
  if (user.role !== wantRole && user.role !== "admin") {
    toast(`This number is registered as a ${user.role}. Taking you to your account.`);
    setTimeout(() => (location.href = home(user.role)), 1400);
  } else location.href = home(user.role);
}
