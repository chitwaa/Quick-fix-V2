import { $, api, esc, icon, logout, money, poll, requireRole, toast } from "../lib";

requireRole("admin");

interface Overview {
  commission_rate: number;
  stats: Record<string, number>;
  applications: {
    user_id: string;
    name: string;
    phone: string;
    skills: string[];
    status: string;
    applied_at?: number;
    nrc: string;
    bio: string;
    years_experience: number;
    docs: { id: string; label: string; review_status: string }[];
  }[];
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

$<HTMLFormElement>("#resetForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $<HTMLInputElement>("#resetPhone");
  try {
    const r = await api<{ name: string; phone: string; login_code: string }>("POST", "/admin/reset-code", { phone: input.value });
    input.value = "";
    alert(`New sign-in code for ${r.name} (${r.phone}):

${r.login_code}

Share it with them privately. It is not shown again.`);
  } catch (ex) {
    toast((ex as Error).message, "error");
  }
});

async function viewDoc(id: string) {
  try {
    const { data_url } = await api<{ data_url: string }>("GET", `/admin/docs/${id}`);
    const ov = document.createElement("div");
    ov.className = "overlay center-modal";
    ov.innerHTML = data_url.startsWith("data:application/pdf")
      ? `<div class="modal-card"><p>PDF document</p><a class="btn btn-primary" download="document.pdf" href="${data_url}">Download</a></div>`
      : `<img class="doc-view" src="${data_url}" alt="Document">`;
    ov.addEventListener("click", () => ov.remove());
    document.body.appendChild(ov);
  } catch (e) {
    toast((e as Error).message, "error");
  }
}

async function review(userId: string, approve: boolean) {
  let reason = "";
  if (!approve) {
    reason = prompt("Reason for rejection (shown to the technician):", "Documents are unclear. Please re-upload.") || "";
    if (!reason) return;
  }
  try {
    await api("POST", `/admin/workers/${userId}/review`, { approve, reason });
    toast(approve ? "Technician approved" : "Application rejected", "success");
    await load();
  } catch (e) {
    toast((e as Error).message, "error");
  }
}

function paint(o: Overview) {
  const s = o.stats;
  const kpi = (label: string, v: string, cls = "") => `<div class="kpi ${cls}"><span>${label}</span><b>${v}</b></div>`;
  $("#kpis").innerHTML = [
    kpi("Commission earned", money(s.commission_earned), "hero"),
    kpi("Gross job value", money(s.gmv)),
    kpi("Held in technician wallets", money(s.wallet_liability)),
    kpi("Paid out to technicians", money(s.worker_payouts)),
    kpi("Paid jobs", String(s.jobs_paid)),
    kpi("Active jobs", String(s.jobs_active)),
    kpi("Customers", String(s.customers)),
    kpi("Verified technicians", String(s.workers_verified)),
    kpi("Pending review", String(s.workers_pending)),
    kpi("Online now", String(s.workers_online)),
  ].join("");
  if (!rateEditing) rateInput.value = String(Math.round(o.commission_rate * 100));

  const apps = $("#apps");
  apps.innerHTML = o.applications.length
    ? `<tr><th>Technician</th><th>Trades</th><th>Documents</th><th>Status</th><th></th></tr>` +
      o.applications
        .map((a) => {
          const chip = a.status === "verified" ? "chip green" : a.status === "rejected" ? "chip red" : "chip amber";
          return `<tr><td><div class="strong">${esc(a.name)}</div><div class="small muted">${esc(a.phone)} · NRC ${esc(a.nrc)}</div>
            <div class="small muted">${a.years_experience}y exp</div></td>
            <td>${esc((a.skills || []).join(", "))}</td>
            <td><div class="doc-thumbs">${a.docs.map((d) => `<button data-doc="${d.id}">${icon("file")}${esc(d.label.replace("NRC / National ID - ", "NRC ").replace("Professional ", ""))}</button>`).join("")}</div></td>
            <td><span class="${chip}">${a.status}</span></td>
            <td style="white-space:nowrap">${
              a.status === "verified"
                ? ""
                : `<button class="btn btn-green btn-sm" data-ok="${a.user_id}">Approve</button>
                   <button class="btn btn-danger btn-sm" data-no="${a.user_id}">Reject</button>`
            }</td></tr>`;
        })
        .join("")
    : `<tr><td class="muted">No applications yet. Register a technician to see them here.</td></tr>`;
  apps.querySelectorAll<HTMLElement>("[data-doc]").forEach((b) => b.addEventListener("click", () => void viewDoc(b.dataset.doc!)));
  apps.querySelectorAll<HTMLElement>("[data-ok]").forEach((b) => b.addEventListener("click", () => void review(b.dataset.ok!, true)));
  apps.querySelectorAll<HTMLElement>("[data-no]").forEach((b) => b.addEventListener("click", () => void review(b.dataset.no!, false)));

  $("#pays").innerHTML = o.recent_payments.length
    ? `<tr><th>When</th><th>Technician</th><th>Service</th><th>Method</th><th>Total</th><th>Commission</th><th>Payout</th></tr>` +
      o.recent_payments
        .map(
          (p) => `<tr><td>${new Date(p.paid_at).toLocaleString()}</td><td>${esc(p.worker)}</td><td>${esc(p.skill)}</td>
          <td>${p.payment_method === "cash" ? "Cash" : "Mobile money"}</td><td>${money(p.total_amount)}</td>
          <td class="strong" style="color:var(--green)">+${money(p.commission_amount)}</td><td>${money(p.worker_payout_amount)}</td></tr>`,
        )
        .join("")
    : `<tr><td class="muted">No payments yet.</td></tr>`;
}

async function load() {
  paint(await api<Overview>("GET", "/admin/overview"));
}

poll(load, 5000);
