import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";

/**
 * `prune-baks.mjs` deletes files, so which directories it walks is the whole contract.
 *
 * Naming one unit directory without `--keep` used to drop that directory from the argument list
 * and fall back to the default, every backup under `output/`. These tests run the script with a
 * tmpdir as its working directory, so even the default it fell back to is a scratch `output/` and
 * never the repo's.
 */

const SCRIPT = resolve(
  join(dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "prune-baks.mjs"),
);

/** Two unit dirs under a scratch `output/`, each with `count` stamped backups of cards.json. */
function fixture(count = 8) {
  const cwd = mkdtempSync(join(tmpdir(), "prune-baks-"));
  for (const unit of ["chapter-1", "chapter-2"]) {
    const dir = join(cwd, "output", "epubs", "book", unit);
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < count; i++) {
      const path = join(dir, `cards.json.pre-test-20260101000${i}.bak`);
      writeFileSync(path, "{}\n");
      // Distinct mtimes, oldest first, so "newest N" has one answer.
      const at = new Date(Date.UTC(2026, 0, 1, 0, i));
      utimesSync(path, at, at);
    }
  }
  return { cwd, cleanup: () => rmSync(cwd, { recursive: true, force: true }) };
}

function run(cwd, args) {
  const out = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: "utf-8" });
  return { status: out.status, stdout: out.stdout ?? "", stderr: out.stderr ?? "" };
}

const baks = (cwd, unit) =>
  readdirSync(join(cwd, "output", "epubs", "book", unit)).filter((name) => name.endsWith(".bak"));

test("naming one unit dir reports only that dir, with no --keep", () => {
  const { cwd, cleanup } = fixture();
  try {
    const { status, stdout } = run(cwd, ["output/epubs/book/chapter-1"]);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /chapter-1/);
    assert.doesNotMatch(stdout, /chapter-2/, "the unit that was not named is not walked");
    assert.match(stdout, /would delete 3 backup\(s\)/);
    assert.equal(baks(cwd, "chapter-1").length, 8, "report mode deletes nothing");
  } finally {
    cleanup();
  }
});

test("--apply on one unit dir prunes that dir and leaves its neighbour alone", () => {
  const { cwd, cleanup } = fixture();
  try {
    const { status, stdout } = run(cwd, ["output/epubs/book/chapter-1", "--apply"]);
    assert.equal(status, 0, stdout);
    assert.doesNotMatch(stdout, /chapter-2/);
    assert.equal(baks(cwd, "chapter-1").length, 5, "the default keeps the newest five");
    assert.equal(baks(cwd, "chapter-2").length, 8, "the neighbour was never touched");
    // The survivors are the newest, so the three oldest stamps are the ones gone.
    for (const i of [0, 1, 2]) {
      const gone = join(
        cwd,
        "output/epubs/book/chapter-1",
        `cards.json.pre-test-20260101000${i}.bak`,
      );
      assert.equal(existsSync(gone), false);
    }
  } finally {
    cleanup();
  }
});

test("--keep takes its value from either side of the directory", () => {
  const { cwd, cleanup } = fixture();
  try {
    for (const args of [
      ["output/epubs/book/chapter-1", "--keep", "2"],
      ["--keep", "2", "output/epubs/book/chapter-1"],
    ]) {
      const { status, stdout } = run(cwd, args);
      assert.equal(status, 0, stdout);
      assert.match(stdout, /would delete 6 backup\(s\)/, args.join(" "));
      assert.doesNotMatch(stdout, /chapter-2/, args.join(" "));
    }
  } finally {
    cleanup();
  }
});

test("with no directory it walks output/ under the working directory", () => {
  const { cwd, cleanup } = fixture();
  try {
    const { status, stdout } = run(cwd, []);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /chapter-1/);
    assert.match(stdout, /chapter-2/);
    assert.match(stdout, /would delete 6 backup\(s\)/);
  } finally {
    cleanup();
  }
});
