import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

/**
 * A scratch checkout with its own bare remote, both in the temp dir, on `main` with one pushed
 * commit: `output/cards.json`, `output/other.json` and `src.js`. Hooks are pointed at an empty
 * folder so the repo's own pre-push hook (which runs the whole CI suite) never fires here.
 *
 * `files` adds more tracked files to that first commit, as `{ "relative/path": "content" }`.
 */
export function scratchRepo({ files = {} } = {}) {
  const base = mkdtempSync(join(tmpdir(), "dash-git-"));
  const remote = join(base, "remote.git");
  const work = join(base, "work");
  const hooks = join(base, "no-hooks");
  mkdirSync(hooks);
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf-8" });
  git(base, "init", "--quiet", "--bare", "--initial-branch=main", remote);
  git(base, "clone", "--quiet", remote, work);
  for (const [k, v] of [
    ["user.name", "Test"],
    ["user.email", "test@example.com"],
    ["core.hooksPath", hooks],
    ["commit.gpgsign", "false"],
  ]) {
    git(work, "config", k, v);
  }
  git(work, "checkout", "--quiet", "-b", "main");
  mkdirSync(join(work, "output"));
  writeFileSync(join(work, "output", "cards.json"), '{"v":1}\n');
  writeFileSync(join(work, "output", "other.json"), '{"v":1}\n');
  writeFileSync(join(work, "src.js"), "export {};\n");
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(work, rel, ".."), { recursive: true });
    writeFileSync(join(work, rel), content);
  }
  git(work, "add", ".");
  git(work, "commit", "--quiet", "-m", "init");
  git(work, "push", "--quiet", "-u", "origin", "main");
  return { base, work, remote, git: (...args) => git(work, ...args) };
}
