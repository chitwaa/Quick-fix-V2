import { $, api, getUser, setSession, toast, type SessionUser } from "../lib";

const params = new URLSearchParams(location.search);
const wantRole = params.get("role") === "worker" ? "worker" : "customer";
const home = (role: string) => (role === "worker" ? "worker.html" : role === "admin" ? "admin.html" : "customer.html");

const existing = getUser();
if (existing && (existing.role === wantRole || existing.role === "admin") && !params.has("switch")) {
  location.replace(home(existing.role));
}

$("#roleBadge").textContent = wantRole === "worker" ? "TECHNICIAN SIGN IN" : "CUSTOMER SIGN IN";
if (wantRole === "worker") $("#lead").textContent = "Sign in or create your technician account. We'll text you a 4-digit code.";

const phoneForm = $<HTMLFormElement>("#phoneForm");
const otpForm = $<HTMLFormElement>("#otpForm");
const nameForm = $<HTMLFormElement>("#nameForm");
const phoneInput = $<HTMLInputElement>("#phone");
const boxes = Array.from(document.querySelectorAll<HTMLInputElement>("#otpBoxes input"));
const sms = $("#sms");

let phone = "";
let pending: { token: string; user: SessionUser } | null = null;
let resendTimer = 0;
let smsTimer = 0;
let lastCode = "";

function show(form: HTMLElement) {
  [phoneForm, otpForm, nameForm].forEach((f) => (f.hidden = f !== form));
}

function showSms(code: string) {
  lastCode = code;
  $("#smsText").textContent = `Your QuickFix code is ${code}. It expires in 5 minutes. Don't share it.`;
  sms.classList.add("show");
  clearTimeout(smsTimer);
  smsTimer = window.setTimeout(() => sms.classList.remove("show"), 9000);
}

sms.addEventListener("click", () => {
  if (!lastCode) return;
  boxes.forEach((b, i) => {
    b.value = lastCode[i] || "";
    b.classList.toggle("filled", !!b.value);
  });
  sms.classList.remove("show");
  otpForm.requestSubmit();
});

function startResend() {
  const btn = $<HTMLButtonElement>("#resendBtn");
  let left = 20;
  btn.disabled = true;
  clearInterval(resendTimer);
  const tick = () => {
    btn.textContent = left > 0 ? `Resend in ${left}s` : "Resend code";
    btn.disabled = left > 0;
    if (left-- <= 0) clearInterval(resendTimer);
  };
  tick();
  resendTimer = window.setInterval(tick, 1000);
}

async function sendCode() {
  const err = $("#phoneErr");
  err.hidden = true;
  const btn = $<HTMLButtonElement>("#sendBtn");
  btn.disabled = true;
  btn.textContent = "Sending";
  try {
    const r = await api<{ phone: string; is_new: boolean; dev_otp?: string }>("POST", "/auth/request-otp", { phone: phoneInput.value });
    phone = r.phone;
    $("#sentTo").textContent = phone.replace(/^(\+260)(\d{2})(\d{3})(\d{4})$/, "$1 $2 $3 $4");
    show(otpForm);
    boxes.forEach((b) => {
    b.value = "";
    b.classList.remove("filled");
  });
    boxes[0].focus();
    startResend();
    if (r.dev_otp) setTimeout(() => showSms(r.dev_otp!), 900);
    else $("#demoNote").hidden = true;
  } catch (e) {
    err.textContent = (e as Error).message;
    err.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = "Send code";
  }
}

phoneForm.addEventListener("submit", (e) => {
  e.preventDefault();
  void sendCode();
});

$("#resendBtn").addEventListener("click", () => void sendCode());
$("#changeBtn").addEventListener("click", () => {
  sms.classList.remove("show");
  show(phoneForm);
});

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
    const t = (e.clipboardData?.getData("text") || "").replace(/\D/g, "").slice(0, 4);
    if (!t) return;
    e.preventDefault();
    boxes.forEach((x, j) => {
      x.value = t[j] || "";
      x.classList.toggle("filled", !!x.value);
    });
    if (t.length === 4) otpForm.requestSubmit();
  });
});

otpForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const code = boxes.map((b) => b.value).join("");
  const err = $("#otpErr");
  err.textContent = "";
  if (code.length < 4) return void (err.textContent = "Enter all 4 digits");
  const btn = $<HTMLButtonElement>("#verifyBtn");
  btn.disabled = true;
  try {
    const r = await api<{ token: string; user: SessionUser; is_new: boolean }>("POST", "/auth/verify-otp", {
      phone,
      code,
      role: wantRole,
    });
    sms.classList.remove("show");
    if (!r.user.full_name) {
      pending = r;
      show(nameForm);
      $<HTMLInputElement>("#fullName").focus();
    } else {
      finish(r.token, r.user);
    }
  } catch (ex) {
    err.textContent = (ex as Error).message;
    boxes.forEach((b) => {
    b.value = "";
    b.classList.remove("filled");
  });
    boxes[0].focus();
  } finally {
    btn.disabled = false;
  }
});

nameForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!pending) return;
  setSession(pending.token, pending.user);
  try {
    const r = await api<{ user: SessionUser }>("POST", "/me", { full_name: $<HTMLInputElement>("#fullName").value });
    finish(pending.token, r.user);
  } catch (ex) {
    toast((ex as Error).message, "error");
  }
});

function finish(token: string, user: SessionUser) {
  setSession(token, user);
  if (user.role !== wantRole && user.role !== "admin") {
    toast(`This number is registered as a ${user.role}. Taking you to your account.`);
  }
  setTimeout(() => (location.href = home(user.role)), user.role !== wantRole && user.role !== "admin" ? 1400 : 0);
}

