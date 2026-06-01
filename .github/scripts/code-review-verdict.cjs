/**
 * code-review-verdict.cjs
 *
 * Reads the machine-readable verdict the Claude review step wrote to
 * `review-verdict.json`, posts/updates a single sticky PR comment summarizing the
 * findings, and GATES the merge:
 *
 *   - Any finding of severity Critical or High  -> core.setFailed (check goes red,
 *     branch protection blocks the merge).
 *   - Only Medium/Low (or none)                 -> check passes; findings are still
 *     posted as a comment for the author to address.
 *
 * FAIL-CLOSED: if the verdict file is missing, empty, or unparseable, we treat it
 * as a blocking failure (the review did not complete, so do not let the PR merge
 * unreviewed). This is the safe direction for a required gate.
 *
 * Expected verdict schema (written by the Claude step in claude-code-review.yml):
 *   {
 *     "summary": "1-3 sentence overall assessment",
 *     "findings": [
 *       {
 *         "severity": "Critical" | "High" | "Medium" | "Low",
 *         "title": "short title",
 *         "file": "path/to/file.ts:123",   // optional
 *         "detail": "what is wrong and why it matters",
 *         "recommendation": "how to fix"   // optional
 *       }
 *     ]
 *   }
 *
 * Called by: .github/workflows/claude-code-review.yml
 */

const fs = require("fs");
const path = require("path");

const MARKER = "<!-- claude-code-review:verdict -->";
const BLOCKING = new Set(["critical", "high"]);
const SEVERITY_ORDER = ["critical", "high", "medium", "low"];
const SEVERITY_LABEL = { critical: "🔴 Critical", high: "🟠 High", medium: "🟡 Medium", low: "⚪ Low" };
const MAX_COMMENT = 60000; // GitHub hard limit is 65536; leave headroom.

/** Best-effort tolerant JSON parse: raw, then strip code fences, then extract outermost object. */
function parseVerdict(raw) {
  const attempts = [];
  attempts.push(raw);
  // Strip a leading/trailing ```json ... ``` fence if the model wrapped it.
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fence) attempts.push(fence[1]);
  // Fall back to the substring between the first { and the last }.
  const first = raw.indexOf("{");
  const last = raw.lastIndexOf("}");
  if (first !== -1 && last > first) attempts.push(raw.slice(first, last + 1));

  for (const candidate of attempts) {
    try {
      return JSON.parse(candidate);
    } catch {
      /* try next */
    }
  }
  return null;
}

async function upsertStickyComment({ github, owner, repo, prNumber, body }) {
  const comments = await github.paginate(github.rest.issues.listComments, {
    owner,
    repo,
    issue_number: prNumber,
    per_page: 100,
  });
  const existing = comments.find((c) => (c.body || "").includes(MARKER));
  if (existing) {
    await github.rest.issues.updateComment({ owner, repo, comment_id: existing.id, body });
  } else {
    await github.rest.issues.createComment({ owner, repo, issue_number: prNumber, body });
  }
}

module.exports = async ({ github, context, core }) => {
  const { owner, repo } = context.repo;
  const prNumber = context.payload.pull_request?.number || context.issue?.number;
  if (!prNumber) {
    core.setFailed("code-review-verdict: could not determine PR number from context.");
    return;
  }

  const verdictPath = path.join(process.env.GITHUB_WORKSPACE || process.cwd(), "review-verdict.json");

  // ---- FAIL-CLOSED: missing / empty / unparseable verdict ----
  let raw = "";
  try {
    raw = fs.readFileSync(verdictPath, "utf8");
  } catch {
    const body = `${MARKER}\n## 🤖 Automated code review: did not complete\n\nThe reviewer did not produce a verdict file (\`review-verdict.json\`). **Failing closed**: a required review must complete before this PR can merge. Re-run the \`code review\` check (push an empty commit or re-run the workflow). If this recurs, inspect the "Claude code review" step logs.`;
    await upsertStickyComment({ github, owner, repo, prNumber, body });
    core.setFailed("code-review-verdict: verdict file missing, failing closed.");
    return;
  }

  const verdict = raw.trim() ? parseVerdict(raw) : null;
  if (!verdict || !Array.isArray(verdict.findings)) {
    const body = `${MARKER}\n## 🤖 Automated code review: malformed verdict\n\nThe reviewer's verdict file was empty or not valid JSON with a \`findings\` array. **Failing closed.** See the "Claude code review" step logs.`;
    await upsertStickyComment({ github, owner, repo, prNumber, body });
    core.setFailed("code-review-verdict: verdict unparseable or missing findings[], failing closed.");
    return;
  }

  // ---- Normalize + bucket findings by severity ----
  const buckets = { critical: [], high: [], medium: [], low: [] };
  for (const f of verdict.findings) {
    const sev = String(f?.severity || "").trim().toLowerCase();
    if (buckets[sev]) buckets[sev].push(f);
    else buckets.low.push({ ...f, severity: "low" }); // unknown severity -> treat as Low (non-blocking)
  }
  const blockingCount = buckets.critical.length + buckets.high.length;

  // ---- Build the comment ----
  const lines = [MARKER];
  if (blockingCount > 0) {
    lines.push(`## 🤖 Automated code review: ❌ ${blockingCount} blocking issue(s)`);
    lines.push("");
    lines.push(
      "Found **Critical/High** issue(s) that block the merge. Fix them (or, if a finding is wrong, reply explaining why and a maintainer can override). Pushing a fix re-runs this check.",
    );
  } else {
    lines.push("## 🤖 Automated code review: ✅ passed");
    lines.push("");
    lines.push("No Critical/High issues found. Any Medium/Low notes below are advisory.");
  }
  if (verdict.summary) {
    lines.push("");
    lines.push(`**Summary:** ${String(verdict.summary).trim()}`);
  }

  for (const sev of SEVERITY_ORDER) {
    const items = buckets[sev];
    if (!items.length) continue;
    lines.push("");
    lines.push(`### ${SEVERITY_LABEL[sev]} (${items.length})`);
    for (const f of items) {
      const where = f.file ? ` \`${String(f.file).trim()}\`` : "";
      lines.push(`- **${String(f.title || "(untitled)").trim()}**${where}`);
      if (f.detail) lines.push(`  - ${String(f.detail).trim()}`);
      if (f.recommendation) lines.push(`  - _Fix:_ ${String(f.recommendation).trim()}`);
    }
  }

  lines.push("");
  lines.push(
    `<sub>Reviewed by Claude (\`claude-opus-4-7\`) against the repo's CLAUDE.md standards. Blocking severities: Critical, High. ${verdict.findings.length} finding(s) total.</sub>`,
  );

  let body = lines.join("\n");
  if (body.length > MAX_COMMENT) {
    body = `${body.slice(0, MAX_COMMENT)}\n\n<sub>...truncated; see the "Claude code review" step logs for the full verdict.</sub>`;
  }

  await upsertStickyComment({ github, owner, repo, prNumber, body });

  // ---- GATE ----
  if (blockingCount > 0) {
    const titles = [...buckets.critical, ...buckets.high]
      .map((f) => `[${f.severity}] ${f.title || "(untitled)"}`)
      .join("; ");
    core.setFailed(`Code review found ${blockingCount} blocking issue(s): ${titles}`);
  } else {
    core.info(
      `Code review passed: ${buckets.medium.length} medium, ${buckets.low.length} low advisory note(s).`,
    );
  }
};
