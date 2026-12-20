import { readFileSync } from "fs";
import { fileURLToPath } from "url";

/**
 * Refuses a flag a script does not know, before the script does anything.
 *
 * The scripts under `scripts/` read their flags with `args.includes("--dry")`, and anything else
 * starting `--` was ignored. So `build-extras.mjs ... --dry-run` was not a dry run: the flag the
 * script looks for is `--dry`, the typo matched nothing, and the paid phase ran. `--help` on a
 * script with no help did the same. deliver-to-anki, backup-anki-decks and queue-new-cards each
 * grew their own refusal after one such accident; this is that rule in one place for the rest of
 * the scripts that spend, delete or touch Anki.
 *
 * It only CHECKS. Each script keeps reading its own flags the way it always has, so adopting this
 * is one call at the top and changes nothing about a valid invocation.
 *
 *   checkScriptArgs(argv, { script: import.meta.url, flags: ["--dry"], valueFlags: ["--lang"] });
 *
 * `flags` take no value; each of `valueFlags` consumes the argument after it. `--help` (or `-h`)
 * prints the script's header comment and exits 0. An unknown flag, or a value flag with nothing
 * after it, prints the known flags and exits `exitCode` (1 by default; pass 2 where the script
 * already uses 1 to mean something else).
 *
 * Returns `{ positional }`: the arguments that are neither a flag nor a flag's value.
 */
export function checkScriptArgs(
  argv,
  {
    script,
    flags = [],
    valueFlags = [],
    exitCode = 1,
    exit = process.exit,
    log = console.log,
    error = console.error,
  } = {},
) {
  if (argv.includes("--help") || argv.includes("-h")) {
    log(scriptUsage(script));
    return exit(0);
  }

  const known = [...flags, ...valueFlags.map((flag) => `${flag} <value>`), "--help"].join(", ");
  const refuse = (problem) => {
    error(`${problem}. Nothing was done.\nknown flags: ${known}`);
    return exit(exitCode);
  };

  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (valueFlags.includes(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return refuse(`${arg} needs a value`);
      i++;
    } else if (flags.includes(arg)) {
      continue;
    } else if (/^--?[A-Za-z]/.test(arg)) {
      // A letter after the dash, so a negative number is still a positional argument.
      return refuse(`unknown flag ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  return { positional };
}

/**
 * A script's usage: the comment block at the top of its own file, without the `//`.
 *
 * Read from the file so the usage and the header cannot drift apart. `script` is the script's
 * `import.meta.url`.
 */
export function scriptUsage(script) {
  if (!script) return "(no usage text)";
  const lines = readFileSync(fileURLToPath(script), "utf-8").split("\n");
  const start = lines[0].startsWith("#!") ? 1 : 0;
  const end = lines.findIndex((line, at) => at >= start && !line.startsWith("//"));
  return lines
    .slice(start, end === -1 ? lines.length : end)
    .map((line) => line.replace(/^\/\/ ?/, ""))
    .join("\n")
    .trim();
}
