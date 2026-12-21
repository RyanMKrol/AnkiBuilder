import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "child_process";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";

const SCRIPTS = resolve(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts"));

/**
 * The scripts that spend, delete or touch Anki refuse a flag they do not know.
 *
 * Their flags are read with `args.includes("--dry")`, so before this a flag that matched nothing
 * was ignored: `build-extras.mjs ... --dry-run` ran the paid phase. Each of these now calls
 * `checkScriptArgs` (src/cli/scriptArgs.js) before it does anything.
 *
 * Checked from source. Running them with a bad flag to watch them refuse would mean that a
 * regression in the very thing under test starts a real build, a real fetch or a real restore.
 */

// Three more scripts refuse unknown flags with their own inline loop, written before the helper
// existed: deliver-to-anki, backup-anki-decks and queue-new-cards.
const GUARDED = [
  "build-base.mjs",
  "build-extras.mjs",
  "build-audio.mjs",
  "final-review.mjs",
  "shadow-run.mjs",
  "learning-pass.mjs",
  "build-reading.mjs",
  "clean-audio.mjs",
  "prune-baks.mjs",
  "undone-unit.mjs",
  "finalize-extras.mjs",
  "extras-order.mjs",
  "generate-kanji-tts.mjs",
  "remaster-epub.mjs",
  "glyph-images.mjs",
  "restore-anki-backup.mjs",
];

const read = (name) => readFileSync(join(SCRIPTS, name), "utf-8");

/** Source with `//` comment lines removed, so a mention in prose does not count as a call. */
const code = (name) =>
  read(name)
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");

test("every guarded script imports checkScriptArgs and calls it with its own file", () => {
  for (const name of GUARDED) {
    const source = code(name);
    assert.ok(
      source.includes('import { checkScriptArgs } from "../src/cli/scriptArgs.js";'),
      `${name} does not import checkScriptArgs`,
    );
    assert.match(
      source,
      /checkScriptArgs\((args|argv|process\.argv\.slice\(2\)), \{\s*script: import\.meta\.url,/,
      `${name} does not call checkScriptArgs on its arguments`,
    );
  }
});

test("the check comes before the script reads any flag of its own", () => {
  for (const name of GUARDED) {
    const source = code(name);
    const checkAt = source.indexOf("checkScriptArgs(", source.indexOf("scriptArgs.js"));
    for (const reader of [".includes(", ".indexOf(", "parseArgs(process.argv"]) {
      // Only uses that follow the argv declaration count; imports and helpers above it are not
      // flag reads.
      const argvAt = source.search(/process\.argv\.slice\(2\)/);
      const firstRead = source.indexOf(reader, argvAt);
      if (firstRead === -1) continue;
      assert.ok(checkAt !== -1 && checkAt < firstRead, `${name}: reads a flag before checking`);
    }
  }
});

test("every flag a guarded script reads is one it declares to the check", () => {
  for (const name of GUARDED) {
    const source = code(name);
    const callAt = source.indexOf("checkScriptArgs(", source.indexOf("scriptArgs.js"));
    const call = source.slice(callAt, source.indexOf("});", callAt));
    const declared = new Set(call.match(/--[a-z][a-z-]*/g) ?? []);
    const body = source.slice(0, callAt) + source.slice(callAt + call.length);

    // The spellings these scripts use to read a flag: a quoted `--name` handed to includes/indexOf
    // or a small lookup helper, and the bare names build-reading, remaster-epub and glyph-images
    // pass to theirs.
    const read = new Set();
    for (const m of body.matchAll(/(?:includes|indexOf|pick|valueOf)\(\s*"(--[a-z][a-z-]*)"/g)) {
      read.add(m[1]);
    }
    for (const m of body.matchAll(/\b(?:flag|has|option|optionAll)\("([a-z][a-z-]*)"\)/g)) {
      read.add(`--${m[1]}`);
    }
    for (const m of body.matchAll(/\bflags\.([a-z]+)\b|\bflags\["([a-z-]+)"\]/g)) {
      read.add(`--${m[1] ?? m[2]}`);
    }
    // `=== "--run"` is how clean-audio collects a repeatable flag.
    for (const m of body.matchAll(/=== "(--[a-z][a-z-]*)"/g)) read.add(m[1]);
    read.delete("--help");

    const undeclared = [...read].filter((flag) => !declared.has(flag));
    assert.deepEqual(undeclared, [], `${name} reads a flag the check would refuse`);
    assert.ok(read.size > 0, `${name}: found no flag reads, so this test is not looking at it`);
  }
});

// prune-baks is the one guarded script that is safe to run: pointed at an empty tmpdir it can only
// report. That is enough to show the wiring works end to end.
test("prune-baks refuses an unknown flag with exit 1 and prints its usage for --help", () => {
  const cwd = mkdtempSync(join(tmpdir(), "unknown-flags-"));
  try {
    const run = (args) =>
      spawnSync(process.execPath, [join(SCRIPTS, "prune-baks.mjs"), ...args], {
        cwd,
        encoding: "utf-8",
      });

    const refused = run(["--aply"]);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /unknown flag --aply\. Nothing was done\./);
    assert.match(refused.stderr, /known flags: --apply, --keep <value>, --help/);
    assert.equal(refused.stdout, "");

    const help = run(["--help"]);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Ages out the `\.bak` restore points/);
    assert.match(help.stdout, /--keep <n>/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
