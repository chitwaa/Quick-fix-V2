import { $, api, countUp, esc, logout, money, moneySheet, poll, requireRole, toast, watchIdle } from "../lib";
import type { PlatformEarnings } from "../../../shared/types";
import { initReview, paintApplicants, type AppSummary } from "../review";

const admin = requireRole("admin");
watchIdle(() => false, () => admin.full_name);

interface Overview {
  commission_rate: number;
  earnings: PlatformEarnings;
  stats: Record<string, number>;
  applications: AppSummary[];
  recent_payments: {
    id: string;
    worker?: string;
    skill?: string;
    total_amount: number;
    commission_amount: number;
    worker_payout_amount: number;
    payment_method: string;
    paid_at: number;
  }[];
}

$("#out").addEventListener("click", () => logout());
let rateEditing = false;
const rateInput = $<HTMLInputElement>("#rate");
rateInput.addEventListener("focus", () => (rateEditing = true));

$("#saveRate").addEventListener("click", async () => {
  try {
    await api("POST", "/admin/settings", { commission_rate: Number(rateInput.value) / 100 });
    rateEditing = false;
    toast("Commission updated", "success");
    await load();
  } catch (e) {
    toast((e as Error).message, "error");
  }
});

interface AdminRow {
  id: string;
  name: string;
  email: string;
  added_by?: string;
  you: boolean;
  can_remove: boolean;
}

async function loadAdmins() {
  const { admins } = await api<{ admins: AdminRow[] }>("GET", "/admin/admins");
  const t = $("#admins");
  t.innerHTML =
    `<tr><th>Admin</th><th>Email</th><th>Added by</th><th></th></tr>` +
    admins
      .map(
        (a) => `<tr><td class="strong">${esc(a.name)}${a.you ? ' <span class="chip">You</span>' : ""}</td><td>${esc(a.email)}</td>
          <td class="muted">${a.added_by ? esc(a.added_by) : "Server setup"}</td>
          <td>${a.can_remove ? `<button class="btn btn-danger btn-sm" data-rm="${a.id}">Remove</button>` : ""}</td></tr>`,
      )
      .join("");
  t.querySelectorAll<HTMLElement>("[data-rm]").forEach((b) =>
    b.addEventListener("click", async () => {
      if (!confirm("Remove this admin? They will be signed out and lose access.")) return;
      try {
        await api("POST", `/admin/admins/${b.dataset.rm}/remove`, {});
        toast("Admin removed", "success");
        await loadAdmins();
      } catch (e) {
        toast((e as Error).message, "error");
      }
    }),
  );
}

$<HTMLFormElement>("#adminAdd").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await api("POST", "/admin/admins", {
      name: $<HTMLInputElement>("#newAdminName").value,
      email: $<HTMLInputElement>("#newAdminEmail").value,
      password: $<HTMLInputElement>("#newAdminPass").value,
    });
    (e.target as HTMLFormElement).reset();
    toast("Admin added. Share the password with them privately.", "success");
    await loadAdmins();
  } catch (ex) {
    toast((ex as Error).message, "error");
  }
});
void loadAdmins();

let lastAvail = -1;
let currentEarnings: PlatformEarnings | null = null;

function paintEarnings(e: PlatformEarnings) {
  currentEarnings = e;
  if (e.available !== lastAvail) {
    lastAvail = e.available;
    countUp($("#earnAvail"), e.available, 600);
  }
  $("#earnStats").innerHTML = `<div><span>Total commission earned</span><b>${money(e.total_commission)}</b></div><div><span>Withdrawn so far</span><b>${money(e.withdrawn)}</b></div>`;
  $<HTMLButtonElement>("#adminWithdraw").disabled = e.available < 10;
  $("#earnTx").innerHTML = e.transactions.length
    ? `<div class="label" style="margin:16px 0 2px">Withdrawals</div>` +
      e.transactions
        .slice(0, 8)
        .map(
          (t) => `<div class="tx"><div class="grow"><div class="strong">Withdrawal by ${esc(t.admin_name)}</div>
          <div class="small faint">${esc(t.provider)} ${esc(t.phone)} · ${esc(t.reference)} (simulated)<br>${new Date(t.created_at).toLocaleString()}</div></div>
          <div style="text-align:right"><div class="amt neg">-${money(t.amount)}</div><div class="small faint num">Left ${money(t.balance_after)}</div></div></div>`,
        )
        .join("")
    : "";
}

$("#adminWithdraw").addEventListener("click", () => {
  const e = currentEarnings;
  if (!e || e.available < 10) return toast("There's less than K10 of commission to withdraw", "error");
  moneySheet({
    title: "Withdraw earnings",
    sub: `Available <b class="num">${money(e.available)}</b> of QuickFix commission. Minimum K10.`,
    cta: "Withdraw",
    phone: "",
    amount: e.available,
    max: e.available,
    onSubmit: async (amount, provider, phone) => {
      const r = await api<{ reference: string }>("POST", "/admin/withdraw", { amount, provider, phone });
      return `${money(amount)} sent to ${provider} (${r.reference}, simulated)`;
    },
    onDone: () => void load(),
  });
});

function paint(o: Overview) {
  const s = o.stats;
  paintEarnings(o.earnings);
  const kpi = (label: string, v: string, cls = "") => `<div class="kpi ${cls}"><span>${label}</span><b>${v}</b></div>`;
  $("#kpis").innerHTML = [
    kpi("Commission earned", money(s.commission_earned), "hero"),
    kpi("Gross job value", money(s.gmv)),
    kpi("Held for customers", money(s.customer_balances)),
    kpi("Held for technicians", money(s.wallet_liability)),
    kpi("Earned by technicians", money(s.worker_payouts)),
    kpi("Withdrawn by technicians", money(s.withdrawn)),
    kpi("Paid jobs", String(s.jobs_paid)),
    kpi("Active jobs", String(s.jobs_active)),
    kpi("Customers", String(s.customers)),
    kpi("Verified technicians", String(s.workers_verified)),
    kpi("Pending review", String(s.workers_pending)),
    kpi("Online now", String(s.workers_online)),
  ].join("");
  if (!rateEditing) rateInput.value = String(Math.round(o.commission_rate * 100));

  paintApplicants(o.applications);

  $("#pays").innerHTML = o.recent_payments.length
    ? `<tr><th>When</th><th>Technician</th><th>Service</th><th>Method</th><th>Total</th><th>Commission</th><th>Payout</th></tr>` +
      o.recent_payments
        .map(
          (p) => `<tr><td>${new Date(p.paid_at).toLocaleString()}</td><td>${esc(p.worker)}</td><td>${esc(p.skill)}</td>
          <td>Via QuickFix</td><td>${money(p.total_amount)}</td>
          <td class="strong" style="color:var(--green)">+${money(p.commission_amount)}</td><td>${money(p.worker_payout_amount)}</td></tr>`,
        )
        .join("")
    : `<tr><td class="muted">No payments yet.</td></tr>`;
}

async function load() {
  paint(await api<Overview>("GET", "/admin/overview"));
}

initReview(() => void load());
poll(load, 5000);
