/**
 * Tiny in-memory imitation of the Supabase REST (PostgREST) endpoints the app uses on the `qf_kv` table,
 * so the Supabase storage code can be tested without a real project. Semantics mirrored from PostgREST:
 *  - GET    ?key=eq.X | like.prefix* | gte.X | gt.X | lt.X | in.("a","b")  (several `key` filters are ANDed), &ver=eq.N
 *           &select=cols &order=key.asc|desc &limit=N        -> array of rows
 *  - POST   (insert)                  -> 409 + code 23505 on duplicate key
 *  - POST   ?on_conflict=key + merge  -> upsert; the body may be an array
 *  - PATCH  ?key=eq.X&ver=eq.N        -> updates only matching rows, returns them with return=representation
 *  - DELETE ?key=gte.X&key=lt.Y       -> deletes the matching rows
 */
import * as http from "http";

interface Row {
  key: string;
  value: string;
  ver: number;
  updated_at?: string;
}

export interface MockStats {
  reads: number;
  writes: number;
  conflicts: number;
  /** Downloads of the whole hot document (a read of key=db that includes the value column). */
  hotDownloads: number;
  /** Cheap version-only reads of the hot document. */
  hotProbes: number;
  deletes: number;
}

export function startMockSupabase(apiKey = "test-service-key"): Promise<{ url: string; close: () => void; stats: MockStats; rows: Map<string, Row> }> {
  const rows = new Map<string, Row>();
  const stats: MockStats = { reads: 0, writes: 0, conflicts: 0, hotDownloads: 0, hotProbes: 0, deletes: 0 };

  /** Parses one PostgREST filter value like `gte.abc` into a predicate on the key. */
  const keyPredicate = (f: string): ((k: string) => boolean) => {
    const dot = f.indexOf(".");
    const op = f.slice(0, dot);
    const val = f.slice(dot + 1);
    if (op === "like") {
      // Postgres LIKE as PostgREST sends it: `*` is the wildcard, `\_` `\%` `\\` are escaped literals.
      const lit = (ch: string) => ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      let re = "";
      for (let i = 0; i < val.length; i++) {
        const ch = val[i];
        if (ch === "\\" && i + 1 < val.length) re += lit(val[++i]);
        else if (ch === "*") re += ".*";
        else re += lit(ch);
      }
      const rx = new RegExp(`^${re}$`, "s");
      return (k) => rx.test(k);
    }
    if (op === "eq") return (k) => k === val;
    if (op === "gte") return (k) => k >= val;
    if (op === "gt") return (k) => k > val;
    if (op === "lt") return (k) => k < val;
    if (op === "lte") return (k) => k <= val;
    if (op === "in") {
      const list = [...val.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1].replace(/\\"/g, '"'));
      return (k) => list.includes(k);
    }
    throw new Error(`mock: unsupported filter ${f}`);
  };

  const matching = (url: URL): Row[] => {
    const preds = url.searchParams.getAll("key").map(keyPredicate);
    const ver = url.searchParams.get("ver");
    const verEq = ver?.startsWith("eq.") ? ver.slice(3) : undefined;
    const since = url.searchParams.get("updated_at");
    const sinceGt = since?.startsWith("gt.") ? since.slice(3) : undefined;
    return [...rows.values()].filter(
      (r) => preds.every((p) => p(r.key)) && (verEq === undefined || String(r.ver) === verEq) && (sinceGt === undefined || (r.updated_at ?? "") > sinceGt),
    );
  };

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString();
    const url = new URL(req.url || "/", "http://mock");
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(body === undefined ? "" : JSON.stringify(body));
    };

    // Simulate network latency so concurrent requests genuinely interleave.
    await new Promise((r) => setTimeout(r, 3 + Math.random() * 12));

    if (req.headers["apikey"] !== apiKey) return send(401, { message: "Invalid API key" });
    if (!url.pathname.endsWith("/rest/v1/qf_kv")) return send(404, { message: "Could not find the table" });
    const prefer = String(req.headers["prefer"] || "");

    if (req.method === "GET") {
      stats.reads++;
      const select = (url.searchParams.get("select") || "*").split(",");
      const keys = url.searchParams.getAll("key");
      if (keys.length === 1 && keys[0] === "eq.db") {
        if (select.includes("value")) stats.hotDownloads++;
        else stats.hotProbes++;
      }
      let hit = matching(url);
      const order = url.searchParams.get("order");
      if (order) {
        hit = hit.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        if (order.endsWith(".desc")) hit.reverse();
      }
      const limit = Number(url.searchParams.get("limit") || 0);
      if (limit) hit = hit.slice(0, limit);
      const pick = (r: Row) => (select[0] === "*" ? r : Object.fromEntries(select.map((c) => [c, (r as any)[c]])));
      return send(200, hit.map(pick));
    }

    if (req.method === "POST") {
      stats.writes++;
      const parsed = JSON.parse(raw);
      const list: Row[] = Array.isArray(parsed) ? parsed : [parsed];
      const merge = prefer.includes("merge-duplicates");
      if (!merge && list.some((b) => rows.has(b.key))) {
        stats.conflicts++;
        return send(409, { code: "23505", message: 'duplicate key value violates unique constraint "qf_kv_pkey"' });
      }
      for (const b of list) rows.set(b.key, { key: b.key, value: b.value, ver: b.ver ?? 0, updated_at: b.updated_at ?? new Date().toISOString() });
      return prefer.includes("return=representation") ? send(201, list.map((b) => rows.get(b.key))) : send(201, undefined);
    }

    if (req.method === "PATCH") {
      stats.writes++;
      const body = JSON.parse(raw) as Partial<Row>;
      const hit = matching(url);
      if (!hit.length) {
        stats.conflicts++;
        return send(200, []);
      }
      for (const row of hit) Object.assign(row, body);
      return send(200, hit);
    }

    if (req.method === "DELETE") {
      stats.deletes++;
      if (!url.searchParams.getAll("key").length) return send(400, { message: "DELETE requires a filter" });
      for (const r of matching(url)) rows.delete(r.key);
      return send(204, undefined);
    }

    send(405, { message: "Method not allowed" });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({ url: `http://127.0.0.1:${addr.port}`, close: () => server.close(), stats, rows });
    });
  });
}
