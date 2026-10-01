import type { JobView } from "../../shared/types";
import { api, esc, icon, money, toast } from "./lib";

export type Party = "customer" | "worker";

/**
 * The price discussion shared by both apps. The starting price is the minimum. Either side proposes a price, the
 * other accepts it or counters, and once someone accepts the price is agreed and locked for good.
 */

/** Changes whenever the panel's content would change, so callers only redraw (and wipe the input) when needed. */
export const negoKey = (j: JobView) => `${j.proposal?.by ?? ""}:${j.proposal?.price ?? ""}:${j.agreed_price ?? ""}`;

export function negoHtml(j: JobView, me: Party, other: string): string {
  const min = j.quoted_price;
  const max = min * 3;
  const p = j.proposal;
  if (j.agreed_price !== undefined) {
    return `<div class="nego-done">${icon("check")}<div><b>Price agreed: ${money(j.agreed_price)}</b><br><span>It's locked and can't be changed now.</span></div></div>`;
  }
  const offer = (label: string, value: number, primary = false) =>
    `<div class="nego-offer"><input id="npPrice" type="number" inputmode="decimal" min="${min}" max="${max}" step="1" value="${value}" aria-label="Price in kwacha"><button class="btn ${primary ? "btn-primary" : "btn-secondary"}" id="npSend">${label}</button></div>`;
  if (p && p.by !== me) {
    return `<div class="nego-prop"><span>${esc(other)} proposes</span><b>${money(p.price)}</b></div>
      <button class="btn btn-primary btn-lg" id="npAccept">Accept ${money(p.price)}</button>
      <p class="small muted nego-or">Or suggest a different price (${money(min)} to ${money(max)}):</p>${offer("Counter", min)}`;
  }
  if (p) {
    return `<div class="nego-prop me"><span>You proposed</span><b>${money(p.price)}</b></div>
      <p class="small muted">Waiting for ${esc(other)} to respond. You can change your offer:</p>${offer("Update", p.price)}`;
  }
  return me === "customer"
    ? `<div class="nego-prop"><span>Starting price (the minimum)</span><b>${money(min)}</b></div>
      <button class="btn btn-primary btn-lg" id="npMin">Agree at ${money(min)}</button>
      <p class="small muted nego-or">Or ask for a different price:</p>${offer("Propose", min)}`
    : `<div class="nego-prop"><span>Starting price (the minimum)</span><b>${money(min)}</b></div>
      <p class="small muted">Talk through the problem first, then set your price (${money(min)} to ${money(max)}). The customer has to agree to it.</p>${offer("Propose price", min, true)}`;
}

/** Wires up the buttons inside the panel. `onChange` receives the updated job after every successful action. */
export function bindNego(root: HTMLElement, j: JobView, onChange: (job: JobView) => void) {
  const send = async (path: "propose" | "accept", body: object) => {
    root.querySelectorAll<HTMLButtonElement>("button").forEach((b) => (b.disabled = true));
    try {
      const r = await api<{ job: JobView }>("POST", `/jobs/${j.id}/price/${path}`, body);
      onChange(r.job);
    } catch (e) {
      toast((e as Error).message, "error");
      root.querySelectorAll<HTMLButtonElement>("button").forEach((b) => (b.disabled = false));
    }
  };
  const input = root.querySelector<HTMLInputElement>("#npPrice");
  root.querySelector("#npAccept")?.addEventListener("click", () => void send("accept", {}));
  root.querySelector("#npMin")?.addEventListener("click", () => void send("propose", { price: j.quoted_price }));
  root.querySelector("#npSend")?.addEventListener("click", () => void send("propose", { price: Number(input?.value) }));
  input?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void send("propose", { price: Number(input.value) });
    }
  });
}
