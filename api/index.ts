import type { VercelRequest, VercelResponse } from "@vercel/node";
import { handle } from "../server/app";

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const url = new URL(req.url || "/", "http://localhost");
  const query: Record<string, string> = {};
  url.searchParams.forEach((v, k) => (query[k] = v));
  // vercel.json rewrites /api/* to this function with the original sub-path in __p (nested catch-all files don't match here).
  let pathname = url.pathname;
  if (query.__p !== undefined) {
    pathname = "/api/" + query.__p;
    delete query.__p;
  }
  const headers: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;

  const out = await handle({
    method: req.method || "GET",
    path: pathname,
    query,
    body: req.body,
    headers,
  });
  res.setHeader("Cache-Control", "no-store");
  for (const [k, v] of Object.entries(out.headers ?? {})) res.setHeader(k, v);
  res.status(out.status).json(out.body);
}
