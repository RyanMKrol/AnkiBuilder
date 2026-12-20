/**
 * The part of a repository's git config that the test suite must never change.
 *
 * `scripts/test-with-write-guard.mjs` compares the config before and after the suite, because a
 * test that runs git against the real repository instead of its scratch one rewrites it (a
 * user.name of "Test", signing off, core.hooksPath in a temp folder).
 *
 * The `[branch "..."]` sections are left out of the comparison. Every `git checkout -b`,
 * `git push -u` and `git branch -d` in ANY worktree of this repository edits them, and all
 * worktrees share one config file. With several agents working at once, one of them pushing a
 * branch while another ran the suite failed the guard with every test passing (2026-12-20, twice
 * in a row). No test has ever damaged a branch section, and one that did would do no harm that
 * outlives the branch.
 */
export function guardedGitConfig(text) {
  if (typeof text !== "string") return text;
  const kept = [];
  let inBranchSection = false;
  for (const line of text.split("\n")) {
    const header = line.match(/^\s*\[([^\]]*)\]/);
    if (header) inBranchSection = /^branch\s/.test(header[1].trim());
    if (!inBranchSection) kept.push(line);
  }
  return kept.join("\n");
}
