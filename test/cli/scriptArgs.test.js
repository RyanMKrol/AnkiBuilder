import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { pathToFileURL } from "url";
import { checkScriptArgs, scriptUsage } from "../../src/cli/scriptArgs.js";

/**
 * `checkScriptArgs` is what stands between a mistyped flag and a paid run, so its three outcomes
 * (carry on, print the usage, refuse) are each pinned here. `exit` is injected and throws, which
 * also proves the function stops at the first problem instead of running on past it.
 */

class Exit extends Error {
  constructor(code) {
    super(`exit ${code}`);
    this.code = code;
  }
}

function check(argv, options = {}) {
  const out = [];
  const err = [];
  try {
    const result = checkScriptArgs(argv, {
      flags: ["--dry", "--no-prepare"],
      valueFlags: ["--lang", "--seed"],
      exit: (code) => {
        throw new Exit(code);
      },
      log: (line) => out.push(line),
      error: (line) => err.push(line),
      ...options,
    });
    return { result, code: null, out: out.join("\n"), err: err.join("\n") };
  } catch (error) {
    if (!(error instanceof Exit)) throw error;
    return { result: null, code: error.code, out: out.join("\n"), err: err.join("\n") };
  }
}

test("known flags, in any position, pass and nothing is printed", () => {
  for (const argv of [
    [],
    ["unit", "extras", "--lang", "ja"],
    ["--lang", "ja", "unit", "extras", "--dry"],
    ["unit", "--dry", "--no-prepare", "--seed", "x", "extras"],
  ]) {
    const { code, out, err } = check(argv);
    assert.equal(code, null, argv.join(" "));
    assert.equal(out + err, "");
  }
});

test("positional arguments leave out the flags and each value flag's value", () => {
  assert.deepEqual(check(["unit", "--lang", "ja", "extras", "--dry"]).result.positional, [
    "unit",
    "extras",
  ]);
  // The value comes out even when the flag is the first argument, which is the case the scripts'
  // own `!a.startsWith("--")` filters get wrong.
  assert.deepEqual(check(["--seed", "abc", "unit"]).result.positional, ["unit"]);
  // A negative number is an argument, not a flag.
  assert.deepEqual(check(["unit", "-5"]).result.positional, ["unit", "-5"]);
});

test("an unknown flag exits 1, names it and lists the known ones", () => {
  // `--dry-run` is the real case: the script reads `--dry`, so this used to be a live run.
  const { code, err, out } = check(["unit", "extras", "--lang", "ja", "--dry-run"]);
  assert.equal(code, 1);
  assert.equal(out, "");
  assert.match(err, /unknown flag --dry-run\. Nothing was done\./);
  assert.match(err, /known flags: --dry, --no-prepare, --lang <value>, --seed <value>, --help/);
});

test("near misses are all refused: a typo, a single dash, and --flag=value", () => {
  for (const bad of ["--dyr", "-dry", "--lang=ja", "--DRY", "--apply"]) {
    const { code, err } = check(["unit", bad]);
    assert.equal(code, 1, bad);
    assert.ok(err.includes(`unknown flag ${bad}`), bad);
  }
});

test("a value flag with no value is refused, not read as the next flag", () => {
  for (const argv of [
    ["unit", "--lang"],
    ["unit", "--lang", "--dry"],
  ]) {
    const { code, err } = check(argv);
    assert.equal(code, 1, argv.join(" "));
    assert.match(err, /--lang needs a value\. Nothing was done\./);
  }
});

test("exitCode moves the refusal off 1 for a script where 1 already means something", () => {
  assert.equal(check(["--nope"], { exitCode: 2 }).code, 2);
  assert.equal(check(["--lang"], { exitCode: 2 }).code, 2);
});

test("--help prints the script's header comment and exits 0, whatever else was passed", () => {
  const dir = mkdtempSync(join(tmpdir(), "script-args-"));
  try {
    const path = join(dir, "pretend.mjs");
    writeFileSync(
      path,
      [
        "#!/usr/bin/env node",
        "// Does a pretend thing.",
        "//",
        "// Usage: node pretend.mjs <dir> [--dry]",
        'import { join } from "path";',
        "// not part of the header",
        "",
      ].join("\n"),
    );
    const script = pathToFileURL(path).href;
    const expected = "Does a pretend thing.\n\nUsage: node pretend.mjs <dir> [--dry]";
    assert.equal(scriptUsage(script), expected);

    for (const argv of [["--help"], ["-h"], ["unit", "--bogus", "--help"]]) {
      const { code, out, err } = check(argv, { script });
      assert.equal(code, 0, argv.join(" "));
      assert.equal(out, expected);
      assert.equal(err, "");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scriptUsage copes with a file that has no shebang, and with no script at all", () => {
  const dir = mkdtempSync(join(tmpdir(), "script-args-"));
  try {
    const path = join(dir, "bare.mjs");
    writeFileSync(path, "// Only a comment.\n// Two lines of it.\n");
    assert.equal(scriptUsage(pathToFileURL(path).href), "Only a comment.\nTwo lines of it.");
    assert.equal(scriptUsage(undefined), "(no usage text)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
