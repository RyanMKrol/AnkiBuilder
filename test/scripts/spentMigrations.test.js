import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import { fileURLToPath, pathToFileURL } from "url";

const SCRIPTS = resolve(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts"));

/**
 * `scripts/` mixes two kinds of file that read identically and must not: STANDING TOOLS you run as
 * part of a procedure, and SPENT MIGRATIONS that ran once against the live decks and would re-apply
 * a decision a human already made and reviewed.
 *
 * The marker is a `// SPENT: <date>` header rather than a `scripts/migrations/` folder, because
 * moving the files would break every doc reference and every muscle-memory path for a distinction
 * that only needs to be visible at the top of the file. This test is what keeps the marker honest:
 * a spent migration says so, and a standing tool does not.
 */

const SPENT = [
  "migrate-deck-numbering.mjs",
  "migrate-reading-to-ttstext.mjs",
  "jumble-number-runs.mjs",
  "split-front-hint.mjs",
  "strip-restatement-notes.mjs",
  "enhance-card-notes.mjs",
  "backfill-audio-text-hash.mjs",
  "absorb-nihongo.mjs",
  "migrate-nihongo-absorption.mjs",
  "retire-nihongo-course.mjs",
  "migrate-absorption-to-additions.mjs",
  "migrate-mark-inherited-audio.mjs",
  "add-verb-forms-family.mjs",
  "backfill-reading-word-cards.mjs",
];

const STANDING = [
  "build-reading.mjs",
  "remaster-epub.mjs",
  "glyph-images.mjs",
  "rebase-collection.mjs",
  "build-kanji-dictionary.mjs",
  "build-joyo-readings.mjs",
  "preflight.mjs",
  "validate-decks.mjs",
  "deliver-to-anki.mjs",
  "restore-anki-backup.mjs",
  "backup-anki-decks.mjs",
  "extras-duplicate-check.mjs",
  "extras-collision-audit.mjs",
  "extras-order.mjs",
  "book-profile.mjs",
  "finalize-base.mjs",
  "finalize-extras.mjs",
  "check-done.mjs",
  "undone-unit.mjs",
  "await-review.mjs",
  "chapter-images.mjs",
  "chapter-outline.mjs",
  "qa-units.mjs",
  "qa-render-unit.mjs",
  "qa-ledger.mjs",
  "chapter-tables.mjs",
  "build-base.mjs",
  "shadow-run.mjs",
  "build-extras.mjs",
  "build-audio.mjs",
  "adversary-learnings.mjs",
  "final-review.mjs",
  "verify-no-proper-name-cards.sh",
  "learning-pass.mjs",
  "epub-hints.mjs",
  "epub-probe.mjs",
  "eval-pass.mjs",
  "vocab-coverage.mjs",
  "paradigm-grid.mjs",
  "clean-audio.mjs",
  "audit-marker-stuck.mjs",
  "generate-kanji-tts.mjs",
  "kanji-tts-ab.mjs",
  "prune-baks.mjs",
  "test-with-write-guard.mjs",
  "verify-apkg-import.mjs",
  "anki-behaviour-probe.mjs",
  "absorption-crosscheck.mjs",
  "reading-vocab-scan.mjs",
  "queue-new-cards.mjs",
];

const read = (name) => readFileSync(join(SCRIPTS, name), "utf-8");

test("every spent migration carries a dated SPENT header saying not to run it", () => {
  for (const name of SPENT) {
    const source = read(name);
    assert.match(source, /^\/\/ SPENT: \d{4}-\d{2}-\d{2}/m, name);
    assert.match(source, /Do not run it as part of any procedure/, name);
  }
});

test("no standing tool is marked spent", () => {
  for (const name of STANDING) {
    assert.doesNotMatch(read(name), /^\/\/ SPENT:/m, name);
  }
});

test("every script in scripts/ is classified as one or the other", () => {
  const present = readdirSync(SCRIPTS).filter((n) => n.endsWith(".mjs"));
  const classified = new Set([...SPENT, ...STANDING]);
  const unclassified = present.filter((n) => !classified.has(n));
  assert.deepEqual(
    unclassified,
    [],
    "a new script has to be added to STANDING or SPENT in this file. That is the whole point of " +
      "the distinction: a spent migration and a standing tool read identically otherwise, and " +
      "re-running a spent one re-applies a decision a human already made and reviewed.",
  );
});

/**
 * A header comment stops nobody, so every spent migration also REFUSES to run: its first import is
 * `src/cli/refuseSpent.js`, which exits 1 unless `--i-know-this-is-spent` was passed.
 *
 * Checked from source, never by running one. Several of these write by default, one calls the
 * model over every unit and two change the live Anki collection, so spawning them from a test to
 * see whether they refuse is the exact accident the guard exists to prevent.
 */
const REFUSE_IMPORT = 'import "../src/cli/refuseSpent.js";';

/** The first import statement in a script, as written. Dynamic `import(` counts too. */
function firstImport(source) {
  const lines = source.split("\n");
  return lines.find((line) => /^\s*import\b/.test(line) || /\bimport\(/.test(line)) ?? null;
}

test("every spent migration's FIRST import is the module that refuses to run it", () => {
  for (const name of SPENT) {
    assert.equal(
      firstImport(read(name)),
      REFUSE_IMPORT,
      `${name}: ESM evaluates imports in order, so the refusal only runs before everything else ` +
        "when it is the first import in the file",
    );
  }
});

test("no standing tool imports the refusal, which would stop it running at all", () => {
  for (const name of STANDING) {
    assert.doesNotMatch(read(name), /refuseSpent/, name);
  }
});

const REFUSE_MODULE = resolve(join(SCRIPTS, "..", "src", "cli", "refuseSpent.js"));

/**
 * A stand-in for a spent script: the refusal first, then an import with a side effect of its own,
 * then a body. Both later steps leave a file behind, so a test can tell whether they ran.
 */
function spentFixture() {
  const dir = mkdtempSync(join(tmpdir(), "refuse-spent-"));
  const imported = join(dir, "imported.txt");
  const ran = join(dir, "ran.json");
  writeFileSync(
    join(dir, "side-effect.mjs"),
    `import { writeFileSync } from "fs";\nwriteFileSync(${JSON.stringify(imported)}, "x");\n`,
  );
  const script = join(dir, "pretend-migration.mjs");
  writeFileSync(
    script,
    [
      `import ${JSON.stringify(pathToFileURL(REFUSE_MODULE).href)};`,
      `import "./side-effect.mjs";`,
      `import { writeFileSync } from "fs";`,
      `writeFileSync(${JSON.stringify(ran)}, JSON.stringify(process.argv.slice(2)));`,
      "",
    ].join("\n"),
  );
  const run = (args) => {
    const out = spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: "utf-8" });
    return { status: out.status, stdout: out.stdout ?? "", stderr: out.stderr ?? "" };
  };
  return { imported, ran, run, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("without the flag a spent script exits 1 before its other imports or its body run", () => {
  const { imported, ran, run, cleanup } = spentFixture();
  try {
    for (const args of [[], ["--dry"], ["output/epubs/book"], ["--help"]]) {
      const { status, stdout, stderr } = run(args);
      assert.equal(status, 1, args.join(" "));
      assert.equal(stdout, "");
      assert.match(stderr, /pretend-migration\.mjs is a SPENT migration and did nothing/);
      assert.match(stderr, /--i-know-this-is-spent/);
      assert.equal(existsSync(imported), false, "a later import was evaluated");
      assert.equal(existsSync(ran), false, "the script body ran");
    }
  } finally {
    cleanup();
  }
});

test("with the flag it runs, and the script never sees the flag among its arguments", () => {
  const { imported, ran, run, cleanup } = spentFixture();
  try {
    const { status, stderr } = run(["--dry", "--i-know-this-is-spent", "some/dir"]);
    assert.equal(status, 0, stderr);
    assert.equal(existsSync(imported), true);
    // Several spent scripts read every argument that is not --dry as a directory.
    assert.deepEqual(JSON.parse(readFileSync(ran, "utf-8")), ["--dry", "some/dir"]);
  } finally {
    cleanup();
  }
});
