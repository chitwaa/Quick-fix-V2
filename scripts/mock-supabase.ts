/**
 * Tiny in-memory imitation of the Supabase REST (PostgREST) endpoints the app uses on the `qf_kv` table,
 * so the Supabase storage code can be tested without a real project. Semantics mirrored from PostgREST:
 *  - GET   ?key=eq.X&select=...        -> array of rows
 *  - POST  (insert)                    -> 409 + code 23505 on duplicate key
 *  - POST  ?on_conflict=key + merge    -> upsert
 *  - PATCH ?key=eq.X&ver=eq.N          -> updates only matching rows, returns them with return=representation
 */
import * as http from "http";

interface Row {
  key: string;
  value: string;
  ver: number;
  updated_at?: string;
}

export function startMockSupabase(apiKey = "test-service-key"): Promise<{ url: string; close: () => void; stats: { reads: number; writes: number; conflicts: number } }> {
  const rows = new Map<string, Row>();
  const stats = { reads: 0, writes: 0, conflicts: 0 };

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

    const filter = (name: string) => {
      const v = url.searchParams.get(name);
      return v?.startsWith("eq.") ? decodeURIComponent(v.slice(3)) : undefined;
    };
    const prefer = String(req.headers["prefer"] || "");

    if (req.method === "GET") {
      stats.reads++;
      const key = filter("key");
      const row = key ? rows.get(key) : undefined;
      const select = (url.searchParams.get("select") || "*").split(",");
      const pick = (r: Row) => (select[0] === "*" ? r : Object.fromEntries(select.map((c) => [c, (r as any)[c]])));
      return send(200, row ? [pick(row)] : []);
    }

    if (req.method === "POST") {
      stats.writes++;
      const body = JSON.parse(raw) as Row;
      const exists = rows.has(body.key);
      if (exists && !prefer.includes("merge-duplicates")) {
        stats.conflicts++;
        return send(409, { code: "23505", message: 'duplicate key value violates unique constraint "qf_kv_pkey"' });
      }
      rows.set(body.key, { key: body.key, value: body.value, ver: body.ver ?? 0 });
      return prefer.includes("return=representation") ? send(201, [rows.get(body.key)]) : send(201, undefined);
    }

    if (req.method === "PATCH") {
      stats.writes++;
      const key = filter("key");
      const ver = filter("ver");
      const body = JSON.parse(raw) as Partial<Row>;
      const row = key ? rows.get(key) : undefined;
      if (!row || (ver !== undefined && String(row.ver) !== ver)) {
        stats.conflicts++;
        return send(200, []);
      }
      Object.assign(row, body);
      return send(200, [row]);
    }

    send(405, { message: "Method not allowed" });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({ url: `http://127.0.0.1:${addr.port}`, close: () => server.close(), stats });
    });
  });
}
