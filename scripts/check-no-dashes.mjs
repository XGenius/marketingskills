#!/usr/bin/env node
// Fails (exit 1) if any em dash (U+2014) or en dash (U+2013) appears in
// user-facing source. Wired into the build/test/pre-commit gates so a dash
// can never reach a shipped surface. See CLAUDE.md "NEVER Use Em Dashes".
import { readFileSync, statSync, readdirSync } from "node:fs";
import { join, extname } from "node:path";

const EM = "—";
const EN = "–";
const ROOTS = ["extension/src", "extension/static", "worker/src"];
const EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".html", ".css", ".md", ".mdx"]);
const SKIP = /\.map$/;

const here = new URL(".", import.meta.url).pathname;
const repo = join(here, "..");

function walk(dir, out) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); }
  catch { return out; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (EXTS.has(extname(e.name)) && !SKIP.test(e.name)) out.push(p);
  }
  return out;
}

// Allow checking explicit files (pre-commit passes staged paths); else scan roots.
const argv = process.argv.slice(2);
let files = [];
if (argv.length) {
  files = argv.filter((f) => EXTS.has(extname(f)) && !SKIP.test(f)).filter((f) => {
    try { return statSync(f).isFile(); } catch { return false; }
  });
} else {
  for (const r of ROOTS) walk(join(repo, r), files);
}

const hits = [];
for (const f of files) {
  let text;
  try { text = readFileSync(f, "utf8"); } catch { continue; }
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    if (line.includes(EM) || line.includes(EN)) {
      const kind = line.includes(EM) ? "em-dash U+2014" : "en-dash U+2013";
      hits.push(`${f}:${i + 1}: ${kind}  ${line.trim().slice(0, 80)}`);
    }
  });
}

if (hits.length) {
  console.error(`✖ Found ${hits.length} forbidden dash(es) in user-facing source:`);
  for (const h of hits) console.error("  " + h);
  console.error('\nReplace with comma, period, colon, or reword. (CLAUDE.md: zero em/en dashes.)');
  process.exit(1);
}
console.log("✓ No em/en dashes in user-facing source.");
process.exit(0);
