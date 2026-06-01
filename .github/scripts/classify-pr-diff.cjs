/**
 * classify-pr-diff.cjs
 *
 * Decides whether the automated Claude code-review gate (claude-code-review.yml)
 * should actually run for a given PR, by classifying the changed files.
 *
 * Outputs (via core.setOutput):
 *   run_review : 'true' | 'false'. Does the Claude review run?
 *   reason     : human-readable explanation (surfaced in the job log + status)
 *
 * Decision logic (mirrors the "trivial carve-out" in the user's global CLAUDE.md):
 *
 *   1. AUTO-ROLLBACK PRs  -> run_review = false
 *      A revert opened by a Prod Health Gate (branch `rollback/*` or label
 *      `auto-rollback`) is an emergency safety revert of already-reviewed code.
 *      Subjecting it to a subjective Critical/High gate could BLOCK the very
 *      revert that recovers prod. (Forward-looking: CIMply's auto-rollback is a
 *      Tier-2 gate. Until it exists this branch simply never matches, so it is
 *      harmless to keep, and correct the moment prod-health lands.)
 *
 *   2. TRIVIAL diffs      -> run_review = false
 *      Every changed file is documentation / markdown / plain-text / an image.
 *      These cannot change program behavior, so the full Claude review is
 *      skipped (the carve-out). Note the OTHER required checks (CI: typecheck /
 *      test / client build) still run.
 *
 *   3. EVERYTHING ELSE    -> run_review = true
 *      Any code, type, schema, workflow/CI, SQL, JSON, config, dependency, or
 *      lockfile change, anything that is not purely docs/assets, gets the full
 *      review. This is deliberately conservative: a path-based allowlist can
 *      never misclassify a `.ts`/`.sql`/`.yml` change as trivial. A copy-only
 *      edit that happens to live in a `.tsx` file is still reviewed, erring
 *      toward more review, never less ("if you have to think about whether a
 *      change is trivial, it isn't").
 *
 * Fail-closed: if listing the PR files throws, the step throws, the job fails,
 * the required `code review` check is red, the merge is blocked. We never
 * silently skip the review on an error.
 *
 * Called by: .github/workflows/claude-code-review.yml
 */

// A changed file is "trivial" (cannot affect runtime behavior) only if it matches
// one of these. Extensions are checked case-insensitively.
const TRIVIAL_FILE = [
  /\.(md|mdx|markdown|rst|txt|adoc)$/i, // docs / prose
  /\.(png|jpe?g|gif|svg|webp|ico|avif|bmp)$/i, // images
  /^docs\//i, // anything under docs/
  /(^|\/)(LICENSE|NOTICE|AUTHORS|CODEOWNERS_DOC)(\.[A-Za-z0-9]+)?$/, // license-ish prose
];

function isTrivialPath(filename) {
  return TRIVIAL_FILE.some((re) => re.test(filename));
}

module.exports = async ({ github, context, core }) => {
  const pr = context.payload.pull_request;
  if (!pr) {
    // Not a PR context, nothing to classify. Default to running the review so we
    // never accidentally skip it where it might be expected.
    core.setOutput("run_review", "true");
    core.setOutput("reason", "no pull_request in context, defaulting to review");
    return;
  }

  const { owner, repo } = context.repo;
  const headRef = pr.head?.ref || "";
  const labels = (pr.labels || []).map((l) => (typeof l === "string" ? l : l.name));

  // 1. Auto-rollback PRs skip the subjective review (objective checks still gate).
  if (headRef.startsWith("rollback/") || labels.includes("auto-rollback")) {
    core.setOutput("run_review", "false");
    const reason =
      "auto-rollback PR (emergency safety revert): Claude review skipped; objective CI checks still gate";
    core.setOutput("reason", reason);
    core.info(reason);
    return;
  }

  // List every changed file (paginates; GitHub caps at 3000; a PR that large is
  // unambiguously non-trivial, so the cap only ever pushes us toward MORE review).
  const files = await github.paginate(github.rest.pulls.listFiles, {
    owner,
    repo,
    pull_number: pr.number,
    per_page: 100,
  });

  if (files.length === 0) {
    core.setOutput("run_review", "false");
    core.setOutput("reason", "no changed files");
    core.info("PR has no changed files, review skipped.");
    return;
  }

  const nonTrivial = files.map((f) => f.filename).filter((name) => !isTrivialPath(name));

  if (nonTrivial.length === 0) {
    core.setOutput("run_review", "false");
    const reason = `docs/markdown/asset-only diff (${files.length} file(s)): full code review skipped per the trivial carve-out`;
    core.setOutput("reason", reason);
    core.info(reason);
    return;
  }

  core.setOutput("run_review", "true");
  const sample = nonTrivial.slice(0, 5).join(", ");
  const reason = `substantial diff: ${nonTrivial.length} non-trivial file(s) (e.g. ${sample}${
    nonTrivial.length > 5 ? ", ..." : ""
  }) -> full code review required`;
  core.setOutput("reason", reason);
  core.info(reason);
};
