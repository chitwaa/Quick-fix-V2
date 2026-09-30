import { context, build } from "esbuild";
import { readdirSync } from "fs";

const entryPoints = readdirSync("src/client/pages")
  .filter((f) => f.endsWith(".ts"))
  .map((f) => `src/client/pages/${f}`);

const prod = !!process.env.VERCEL || process.env.NODE_ENV === "production";
const options = {
  entryPoints,
  bundle: true,
  outdir: "public/js",
  format: "iife",
  target: "es2020",
  minify: prod,
  sourcemap: !prod,
  logLevel: "info",
};

if (process.argv.includes("--watch")) {
  const ctx = await context(options);
  await ctx.watch();
} else {
  await build(options);
}
