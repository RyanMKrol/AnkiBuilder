#!/usr/bin/env node
// Every deterministic check that should pass BEFORE a unit is handed to a human reviewer, in one
// command. Run it at the end of a build, before you post the review link, and before a deliver.
//
// This file is arg parsing, a scope filter and a printer. The checks themselves — and the loader,
// scope model and severity tiers they hang off — live in src/audit/, behind unit tests. Adding a
// check is one `defineCheck` plus one line in src/audit/checks/index.js; nothing here changes.
//
// Usage:
//   node scripts/preflight.mjs --all [output-root]       every collection under the root
//   node scripts/preflight.mjs <collection-dir>          one book / course / template deck
//   node scripts/preflight.mjs --all --schema-only       just the schema pass (validate-decks)
//   node scripts/preflight.mjs --all --scope unit        only the per-unit checks
//   node scripts/preflight.mjs --all --only card-ids     one check by id
//   node scripts/preflight.mjs --all --verbose           print passing checks too
//   node scripts/preflight.mjs <collection-dir> --only <check-id> --accept --note "why"
//                                                        record that check's unreviewed ACK
//                                                        findings for that one collection
//
// --accept records whatever the run reported, so the run's scope is the acceptance's scope. Name
// the collection and the check: `--all --accept` records every unreviewed ACK finding in every
// collection under one note, including ones nobody has looked at.
//
// Exit 0 when nothing blocks. Exit 1 on any FAIL finding, or any ACK finding nobody has accepted.
// Exit 2 when the command itself is wrong: an unknown flag, scope or check id, or no target. Each
// of those used to run nothing, print "preflight clean" and exit 0.
import {
  ALL_CHECKS,
  SCHEMA_ONLY_CHECKS,
  SCOPES,
  acceptFindings,
  audit,
  formatReport,
  selectionProblems,
} from "../src/audit/index.js";
import { checkScriptArgs } from "../src/cli/scriptArgs.js";

const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const valueOf = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : null;
};

const USAGE = "usage: preflight.mjs --all [output-root] | <collection-dir>  (--help for more)";

if (has("--help")) {
  console.log(
    [
      "usage: preflight.mjs --all [output-root] | <collection-dir>",
      "  --schema-only       run the schema check only (what validate-decks is)",
      "  --scope <s>         one of: " + SCOPES.join(", "),
      "  --only <id>         a single check id (comma-separated for several)",
      "  --verbose           print passing checks as well as findings",
      "  --accept [--note]   record the unreviewed ACK findings THIS run reports, in",
      "                      .preflight-accepted.json. Scope it: <collection-dir> --only <id>",
    ].join("\n"),
  );
  process.exit(0);
}

// An unknown flag is refused, and a value flag needs its value. The positionals are what is left
// once the flags and their values are taken out.
const { positional } = checkScriptArgs(args, {
  script: import.meta.url,
  flags: ["--all", "--schema-only", "--verbose", "--accept"],
  valueFlags: ["--scope", "--only", "--note"],
  exitCode: 2,
});

const all = has("--all");
const scope = valueOf("--scope");
const only = valueOf("--only");
const checks = has("--schema-only") ? SCHEMA_ONLY_CHECKS : ALL_CHECKS;
const selection = { scopes: scope ? [scope] : SCOPES, only: only ? only.split(",") : null };

if (!all && !positional[0]) {
  console.error(USAGE);
  process.exit(2);
}

// A scope or check id that selects nothing is refused before anything is loaded. It used to run
// zero checks and report clean.
const problems = selectionProblems(checks, selection);
if (problems.length) {
  for (const problem of problems) console.error(problem);
  console.error("Nothing was checked.");
  process.exit(2);
}

const result = audit({
  outputRoot: all ? positional[0] || "output" : "output",
  collectionDir: all ? null : positional[0],
  checks,
  ...selection,
});

// An empty output root is not a failure. A fresh clone has no deck state at all, and a command that
// found nothing must never be indistinguishable from one that found something broken.
if (result.workspace.missing || result.workspace.collections.length === 0) {
  console.log(`(no collections found under ${result.workspace.root})`);
  process.exit(0);
}

for (const line of formatReport(result, { verbose: has("--verbose") })) console.log(line);

// From here the script sets process.exitCode and lets node end by itself. process.exit() drops
// whatever stdout has not yet written to a pipe (pipes are asynchronous on macOS), so a long
// report piped to `tail` or `grep` lost its end, and the end is the verdict. With 5,000 findings
// four runs in six were cut off part way through the list.
if (has("--accept")) {
  const written = acceptFindings(result.results, { note: valueOf("--note") });
  const added = written.reduce((n, w) => n + w.added, 0);
  console.log(
    added
      ? `\naccepted ${added} finding(s) into ${written.length} acknowledgement file(s):\n` +
          written.map((w) => `  ${w.path}  (+${w.added})`).join("\n")
      : "\nnothing to accept — no unreviewed ACK findings",
  );
  process.exitCode = 0;
} else {
  process.exitCode = result.exitCode;
}
