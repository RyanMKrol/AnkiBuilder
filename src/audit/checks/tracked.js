import { spawnSync } from "child_process";
import { relative } from "path";
import { defineCheck } from "../registry.js";
import { UNIT_FILES } from "../units.js";

/**
 * A SIGNED-OFF UNIT THAT GIT DOES NOT HOLD.
 *
 * The hand-reviewed JSON under `output/` is tracked, and git is the only backup it has (see the
 * comments in .gitignore). Tracking is per file, though, and a new unit's `cards.json` is untracked
 * until somebody runs `git add` on it. Nothing noticed when nobody did: the dashboard's Deliver
 * commits only the files it wrote itself, counts the untracked ones and shows the number nowhere. A
 * unit could be reviewed, delivered and studied for weeks while existing on one disk.
 *
 * So: for every unit a human has signed off (`reviewed` or `done` in cards.json, `reviewed` in
 * corpus.json), each of its two JSON files must be known to git. Untracked is a FAIL that names the
 * file. An ignored file is not reported, since ignoring is a decision somebody wrote down, and a
 * modified tracked file is not this check's business either: the dashboard's commit guard owns that.
 *
 * An unreviewed unit is left alone on purpose. A build in progress is normally uncommitted until its
 * gate, and reporting it would make every build red from its first step.
 *
 * ISOLATION (CLAUDE.md golden rule 7): one git call per collection, naming only that collection's
 * own unit files. It never lists a directory, so a snapshot folder sitting beside the units is not
 * looked into, and no second collection is read.
 */

/**
 * Which of `paths` (relative to `dir`) are untracked and not ignored, by asking git once.
 *
 * Returns `{ untracked: [...] }`, or `{ unavailable: "why" }` when the question cannot be answered:
 * the folder is not inside a git work tree (a test's tmpdir, a copied output folder), or git cannot
 * be run at all. It never throws.
 *
 * The environment is passed without the GIT_* variables. Git exports GIT_DIR to every hook it runs,
 * and from a linked worktree that path is absolute, so a git started by a pre-push hook answers
 * about the hook's repository whatever directory it is run in (scripts/test-with-write-guard.mjs
 * has the incident). This call has to answer about the repository that contains `dir`.
 */
export function listUntrackedFiles(dir, paths) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  // Read-only in fact as well as in intent: never take the index lock for an opportunistic refresh.
  env.GIT_OPTIONAL_LOCKS = "0";

  let result;
  try {
    result = spawnSync(
      "git",
      ["--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z", "--", ...paths],
      { cwd: dir, env, encoding: "utf-8", maxBuffer: 16 * 1024 * 1024 },
    );
  } catch (error) {
    return { unavailable: `git could not be run (${error.message})` };
  }
  if (result.error) {
    return {
      unavailable:
        result.error.code === "ENOENT"
          ? "git is not installed, so tracking cannot be checked"
          : `git could not be run (${result.error.message})`,
    };
  }
  if (result.status !== 0) {
    const stderr = String(result.stderr ?? "").trim();
    if (/not a git repository/i.test(stderr)) {
      return { unavailable: "this collection is not inside a git work tree" };
    }
    return {
      unavailable: `git ls-files failed (${stderr.split("\n")[0] || `exit ${result.status}`})`,
    };
  }
  return { untracked: String(result.stdout).split("\0").filter(Boolean) };
}

/** What a human signed off, in the words the finding uses. Null for a unit nobody has. */
function signedOff(unit) {
  if (unit.meta?.done === true) return "done";
  if (unit.meta?.reviewed === true || unit.corpus?.meta?.reviewed === true) return "reviewed";
  return null;
}

/**
 * Builds the check around a git call, so a test can hand in a fake one and need no repository.
 * `listUntracked(dir, paths)` has the contract of `listUntrackedFiles` above.
 */
export function makeReviewedUntrackedCheck({ listUntracked = listUntrackedFiles } = {}) {
  return defineCheck({
    id: "reviewed-untracked",
    title: "reviewed, not in git",
    scope: "collection",
    tier: "FAIL",
    run({ collection, units }) {
      // path relative to the collection -> what to say about it
      const candidates = new Map();
      for (const unit of units) {
        const state = signedOff(unit);
        if (!state) continue;
        for (const file of UNIT_FILES) {
          const entry = unit.files?.[file];
          if (!entry?.present) continue;
          candidates.set(relative(collection.dir, entry.path), { unit, file, state, entry });
        }
      }
      if (!candidates.size) return { findings: [], summary: "no signed-off unit to check" };

      const answer = listUntracked(collection.dir, [...candidates.keys()]);
      if (!answer || answer.unavailable) {
        return { skipped: answer?.unavailable ?? "git gave no answer" };
      }

      const findings = [];
      for (const path of answer.untracked ?? []) {
        const candidate = candidates.get(path);
        // Git answering about a path nobody asked for is not a finding about a unit.
        if (!candidate) continue;
        const { unit, file, state, entry } = candidate;
        findings.push({
          key: `${unit.name}/${file}`,
          message:
            `${unit.name}/${file} is ${state} and git does not track it. Git is the only backup ` +
            `this file has, so commit it: git add "${entry.path}"`,
        });
      }
      return {
        findings,
        summary: `${candidates.size} file(s) of signed-off units are tracked or ignored`,
      };
    },
  });
}

export const reviewedUntrackedCheck = makeReviewedUntrackedCheck();
