#!/usr/bin/env node
// Gate 1's hand-over as one command: runs every step SKILL.md requires between building a base unit
// and sending its review link, in order, and prints the link only if all of them ran
// (src/cards/finalizeBase.js has the reasoning).
//
// Usage:
//   node scripts/finalize-base.mjs <base-run-dir>          run the steps, then print the link or why not
//   node scripts/finalize-base.mjs <base-run-dir> --dry    print the plan and run nothing
//
// ⚠️ The final review step spends one Opus call. `--dry` spends nothing.
//
// It decides nothing and opens nothing for you. Read each report, open every chart the image list
// names, and hand the link over with a line on each numbered run and anything a report flagged.
import { spawnSync } from "child_process";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import {
  baseUnitBlocker,
  finalizeBasePlan,
  handOverVerdict,
  readBaseUnit,
  reviewPath,
  stepVerdict,
} from "../src/cards/finalizeBase.js";
import { checkScriptArgs } from "../src/cli/scriptArgs.js";

const REPO = resolve(join(dirname(fileURLToPath(import.meta.url)), ".."));
const args = process.argv.slice(2);
const { positional } = checkScriptArgs(args, { script: import.meta.url, flags: ["--dry"] });
const dry = args.includes("--dry");

if (!positional[0]) {
  console.error("usage: finalize-base.mjs <base-run-dir> [--dry]");
  process.exit(1);
}
const runDir = resolve(positional[0]);
const cards = readBaseUnit(runDir);
const blocker = baseUnitBlocker(runDir, cards);
if (blocker) {
  console.error(`✗ ${blocker}`);
  process.exit(1);
}

const plan = finalizeBasePlan(runDir, { meta: cards.meta ?? {} });
const results = [];
for (const step of plan.steps) {
  console.log(`\n${"═".repeat(72)}`);
  console.log(`▶ ${step.name}${step.spends ? " ⚠️ spends" : ""} — ${step.why}`);
  console.log(`  node ${step.argv.join(" ")}`);
  console.log("═".repeat(72));
  if (dry) continue;
  const { status, error } = spawnSync(process.execPath, step.argv, { cwd: REPO, stdio: "inherit" });
  results.push({ step, status: error ? null : status });
  if (error) console.error(`\n${step.name} could not run: ${error.message}`);
}
for (const line of plan.skipped) console.log(`\n(skipped) ${line}`);
if (dry) process.exit(0);

console.log(`\n${"═".repeat(72)}`);
console.log("gate 1 hand-over summary");
for (const { step, status } of results) {
  const verdict = stepVerdict(step, status);
  const text =
    verdict === "ok"
      ? "clean"
      : verdict === "judge"
        ? step.gates
          ? "BLOCKS THE LINK"
          : "HAS SOMETHING FOR YOU TO JUDGE"
        : `COULD NOT RUN (exit ${status})`;
  console.log(
    `  ${verdict === "ok" ? "✓" : verdict === "judge" ? "•" : "✗"} ${step.name}: ${text}`,
  );
}

const { handOver, reasons } = handOverVerdict(plan, results);
if (!handOver) {
  console.log(`\nNo review link yet: ${reasons.join("; ")}. Fix it and run this again.`);
  process.exit(1);
}
const path = reviewPath(runDir);
console.log(
  "\nEvery step ran. Before you hand this over: open every chart the image list names, and say a " +
    "line about each numbered run and anything flagged above.",
);
console.log(
  path
    ? `Review link (dashboard on its default port): http://localhost:4321${path}`
    : "This folder is not one the dashboard addresses by number; take the link off its home page.",
);
