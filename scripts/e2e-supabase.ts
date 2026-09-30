/**
 * Runs the full end-to-end scenario against the Supabase storage backend (via the mock REST server),
 * then hammers it with concurrent writes to prove compare-and-set + retry never loses an update.
 */
import assert from "assert";
import { startMockSupabase } from "./mock-supabase";

async function main() {
  const mock = await startMockSupabase("sb_test_key");
  process.env.QF_STORE = ""; // let storeMode() choose supabase from the env vars below
  process.env.SUPABASE_URL = mock.url;
  process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_test_key";

  const { storeMode } = await import("../server/store");
  assert.equal(storeMode(), "supabase", "should select the supabase backend");

  const scenario = await import("./e2e"); // full scenario (accounts, matching, chat, payment, commission)
  await scenario.done;

  const { handle } = await import("../server/app");
  const call = async (path: string, body?: unknown) => (await handle({ method: "POST", path, query: {}, body, headers: {} })) as { status: number; body: any };

  // 12 simultaneous sign-ups all mutate the same database row. Every one must survive.
  const phones = Array.from({ length: 12 }, (_, i) => `09776000${String(i).padStart(2, "0")}`);
  const made = await Promise.all(phones.map((phone) => call("/api/auth/register", { phone, name: "Load Test", role: "customer", code: "123456" })));
  assert.ok(made.every((r) => r.status === 200), `all sign-ups succeed: ${made.map((r) => r.status)}`);
  const back = await Promise.all(phones.map((phone, i) => call("/api/auth/login", { phone, code: "123456" })));
  assert.ok(back.every((r) => r.status === 200), `every account survived concurrent writes: ${back.map((r) => r.status)}`);

  console.log(`Supabase backend OK. Conflicts detected and retried: ${mock.stats.conflicts}, reads: ${mock.stats.reads}, writes: ${mock.stats.writes}`);
  mock.close();
  process.exit(0);
}

main().catch((e) => {
  console.error("FAIL", e);
  process.exit(1);
});
