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

  // The hot document is only downloaded when it has changed: unchanged reads cost a tiny version probe.
  const dl0 = mock.stats.hotDownloads;
  const probes0 = mock.stats.hotProbes;
  for (let i = 0; i < 30; i++) assert.equal((await handle({ method: "GET", path: "/api/config", query: {}, body: undefined, headers: {} })).status, 200);
  assert.equal(mock.stats.hotDownloads - dl0, 0, "30 unchanged reads downloaded the hot document 0 times");
  assert.ok(mock.stats.hotProbes - probes0 >= 30, "each did a version probe instead");

  // Prefix scans are exact: `_` in an id is a literal underscore, never a LIKE wildcard that could leak someone else's rows.
  const { rowPutMany, rowScan, rowDeleteRange } = await import("../server/store");
  await rowPutMany([["led:u_a1:1", "mine"], ["led:uXa1:1", "someone else's"], ["led:u_a1:2", "mine too"]]);
  assert.deepEqual((await rowScan("led:u_a1:")).map((r) => r.value), ["mine", "mine too"], "u_a1 doesn't match uXa1");
  assert.deepEqual((await rowScan("led:u_a1:", { desc: true, limit: 1 })).map((r) => r.value), ["mine too"]);
  assert.deepEqual((await rowScan("led:u_a1:", { after: "led:u_a1:1" })).map((r) => r.value), ["mine too"], "'after' skips earlier keys");
  await rowDeleteRange("led:u_a1:");
  assert.equal((await rowScan("led:u_a1:")).length, 0, "range delete removed them");
  assert.equal((await rowScan("led:uXa1:")).length, 1, "and left the look-alike alone");
  await rowDeleteRange("led:uXa1:");

  // Heartbeats write only the technician's own row: the hot row's version doesn't move.
  const tech = await call("/api/auth/register", { phone: "0966123456", name: "Beat Tech", role: "worker", code: "123456" });
  const hotVer = () => mock.rows.get("db")!.ver;
  const v0 = hotVer();
  for (let i = 0; i < 20; i++) {
    const r = await handle({ method: "POST", path: "/api/worker/location", query: {}, body: { lat: -15.4 + i * 1e-4, lng: 28.28 }, headers: { authorization: `Bearer ${tech.body.token}` } });
    assert.equal(r.status, 200);
  }
  assert.equal(hotVer(), v0, "20 heartbeats didn't write the hot row");
  assert.ok(mock.rows.has(`presence:${tech.body.user.id}`), "the position went to its own row");
  assert.ok((await rowScan("presence:", { updatedAfter: Date.now() - 3600_000 })).length >= 1, "recent positions are loaded");
  assert.equal((await rowScan("presence:", { updatedAfter: Date.now() + 60_000 })).length, 0, "positions older than the cut-off aren't even read");
  const prefixes = new Set([...mock.rows.keys()].map((k) => k.split(":")[0]));
  for (const p of ["db", "led", "msg", "presence", "doc"]) assert.ok(prefixes.has(p), `the store holds ${p} rows`);

  console.log(`Supabase backend OK. Conflicts detected and retried: ${mock.stats.conflicts}, reads: ${mock.stats.reads}, writes: ${mock.stats.writes}, full hot downloads: ${mock.stats.hotDownloads}, probes: ${mock.stats.hotProbes}`);
  mock.close();
  process.exit(0);
}

main().catch((e) => {
  console.error("FAIL", e);
  process.exit(1);
});
