import { basename } from "path";

/**
 * Stops a spent migration from running unless the caller says they know it is spent.
 *
 * Import it for its side effect, as the FIRST import of every script marked `// SPENT:` in
 * `scripts/`. ESM evaluates a file's imports in the order they are written, so this module runs,
 * and exits, before any other module the script imports has evaluated.
 *
 * Why it exists. The `// SPENT:` header is a comment, and a comment stops nobody. These scripts
 * ran once against the live decks and stay in `scripts/` as the record of what they did
 * (DECISIONS.md, "A spent migration stays in scripts/"). Several write by default.
 * `jumble-number-runs.mjs` with no arguments ran the model over every cards.json under `output/`,
 * and `migrate-deck-numbering.mjs` with no arguments moved and deleted decks in the live Anki
 * collection. A mistyped name or a shell-history recall was enough.
 *
 * The flag is removed from `process.argv` once it has been seen. Several of these scripts treat
 * every argument that is not `--dry` as a directory, so leaving it in would hand them a path named
 * `--i-know-this-is-spent`. Removing it here means none of them has to know about it.
 *
 * Nothing else may import this module: importing it without the flag ends the process.
 * `test/scripts/spentMigrations.test.js` checks both halves, that every spent script imports it
 * first and that no standing tool imports it at all.
 */

export const SPENT_FLAG = "--i-know-this-is-spent";

const at = process.argv.indexOf(SPENT_FLAG);

if (at === -1) {
  const name = basename(process.argv[1] ?? "this script");
  console.error(
    `${name} is a SPENT migration and did nothing. It ran once against the live decks and is ` +
      "kept only as a record of what it did. Running it again re-applies a decision that was " +
      "already made and reviewed, and some of these scripts write to output/, call the model or " +
      "change the live Anki collection without asking. If you really mean to run it, read the " +
      `header comment at the top of the file first, then pass ${SPENT_FLAG}.`,
  );
  process.exit(1);
}

// Every occurrence, so passing it twice does not leave one behind as a positional argument.
process.argv = process.argv.filter((arg) => arg !== SPENT_FLAG);
