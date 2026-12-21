/**
 * Turns a run's results into lines. Pure: returns an array of strings, so the report can be
 * asserted on in a test without capturing stdout.
 *
 * The COVERAGE HEADER comes first, and it is the reason this file exists. "preflight clean" has
 * meant, at various times, "every check passed", "the checks that could see anything passed" and
 * "nothing here matched my regex" — and it printed identically in all three cases. Naming what was
 * examined (collections by kind, units by shape, directories nobody could place, checks that were
 * skipped for want of input) is what makes the last line a claim instead of a mood.
 */

const TIER_MARK = { FAIL: "✗", ACK: "!", INFO: "·" };

export function formatReport({ coverage, results, staleAccepted = [] }, { verbose = false } = {}) {
  const lines = [];
  lines.push(...coverageLines(coverage));

  const byTarget = new Map();
  for (const result of results) {
    if (!byTarget.has(result.target)) byTarget.set(result.target, []);
    byTarget.get(result.target).push(result);
  }
  // A collection's leftover acceptances are printed in that collection's own section, which has to
  // exist for that even when none of its checks has anything to say.
  const staleByTarget = new Map(staleAccepted.map((stale) => [stale.label, stale]));
  for (const label of staleByTarget.keys()) if (!byTarget.has(label)) byTarget.set(label, []);

  for (const [target, group] of byTarget) {
    const interesting = group.filter(
      (r) => r.findings.length || r.notes.length || r.skipped || verbose,
    );
    const stale = staleByTarget.get(target);
    if (!interesting.length && !stale) continue;
    lines.push("", `── ${target} ${"─".repeat(Math.max(0, 56 - target.length))}`);
    for (const result of interesting) lines.push(...resultLines(result, { verbose }));
    if (stale) lines.push(...staleAcceptedLines(stale, { verbose }));
  }

  lines.push(
    "",
    ...verdictLines(results, { verbose, checksDeclared: coverage.checksDeclared ?? null }),
  );
  return lines;
}

function coverageLines(coverage) {
  const kinds = Object.entries(coverage.collectionsByKind)
    .map(([kind, n]) => `${n} ${kind}`)
    .join(", ");
  const shapes = Object.entries(coverage.unitsByShape)
    .filter(([, n]) => n > 0)
    .map(([shape, n]) => `${n} ${shape}`)
    .join(", ");

  const lines = [
    `coverage: ${coverage.collections} collection(s)${kinds ? ` (${kinds})` : ""}, ` +
      `${coverage.units} unit(s)${shapes ? ` (${shapes})` : ""}, ` +
      `${coverage.checksDeclared} check(s) declared` +
      (coverage.checksSkipped ? `, ${coverage.checksSkipped} skipped for want of input` : ""),
    `          root ${coverage.root}`,
  ];
  for (const { dir, kind } of coverage.retired ?? []) {
    lines.push(`          – ${dir} is a retired ${kind}, not scanned`);
  }
  for (const dir of coverage.unknownGroups) {
    lines.push(`          ? ${dir} is not epubs/, courses/ or templates/ — not scanned`);
  }
  for (const dir of coverage.unmatchedDirs) {
    lines.push(`          ? ${dir} holds unit files but matches no known unit shape`);
  }
  return lines;
}

function resultLines(result, { verbose }) {
  const lines = [];
  const mark = TIER_MARK[result.tier];
  const label = result.title.padEnd(22);

  if (result.skipped) {
    lines.push(`  – ${label}skipped: ${result.skipped}`);
    return lines;
  }

  if (result.tier === "FAIL") {
    if (result.findings.length) {
      lines.push(`  ${mark} ${label}${result.findings.length} finding(s) [FAIL]`);
      for (const finding of result.findings) lines.push(`      ${finding.message}`);
    } else if (verbose) {
      lines.push(`  ✓ ${label}${result.summary ?? "ok"}`);
    }
  } else if (result.tier === "ACK") {
    if (result.unreviewed.length) {
      lines.push(
        `  ${mark} ${label}${result.unreviewed.length} UNREVIEWED of ${result.findings.length} [ACK]`,
      );
      for (const finding of result.unreviewed) {
        lines.push(`      ${finding.message}`);
        if (finding.acceptedAs) {
          lines.push(`        changed since it was accepted as: ${finding.acceptedAs.message}`);
        }
      }
      lines.push(`      accept these with:  ${acceptCommand(result)}`);
    } else if (result.findings.length) {
      lines.push(`  ✓ ${label}${result.findings.length} finding(s), all acknowledged [ACK]`);
    } else if (verbose) {
      lines.push(`  ✓ ${label}${result.summary ?? "ok"}`);
    }
  } else if (result.findings.length) {
    // An INFO check's whole value is the LIST — "412 cards break the pinned romanization style" is
    // not actionable without knowing which. But 412 lines in the default report is the wallpaper
    // this module exists to prevent, so the count shows always and the list shows under --verbose.
    lines.push(`  ${mark} ${label}${result.findings.length} finding(s) [INFO]`);
    if (verbose) for (const finding of result.findings) lines.push(`      ${finding.message}`);
  } else if (verbose) {
    lines.push(`  ✓ ${label}${result.summary ?? "ok"}`);
  }

  for (const note of result.notes) lines.push(`  · ${label}${note}`);
  return lines;
}

/**
 * The NOTE for one acknowledgement file's leftover acceptances: a count always, the list under
 * `--verbose`. It is printed with the note mark and is not a finding, so it is in no tier, in no
 * count in the verdict, and cannot block. It names what is there and prescribes nothing: whether to
 * remove a leftover acceptance is a human's decision, and nothing here edits the file.
 */
function staleAcceptedLines({ entries }, { verbose }) {
  const label = "accepted findings".padEnd(22);
  const lines = [
    `  · ${label}${entries.length} accepted finding(s) no longer match anything` +
      (verbose ? "" : " (--verbose lists them)"),
  ];
  if (!verbose) return lines;
  for (const { checkId, key, at, message, why } of entries) {
    const when = typeof at === "string" ? `  (accepted ${at.slice(0, 10)})` : "";
    lines.push(`      ${checkId}  ${key}${when}: ${why}`);
    if (message) lines.push(`          was: ${message}`);
  }
  return lines;
}

/**
 * The command that accepts one result's unreviewed findings, runnable exactly as printed.
 *
 * It names the directory and the check, so it accepts these findings and no others. The hint used
 * to be `preflight.mjs --accept --only <id>`, which names no target and exits with the usage
 * message, and the obvious repair (`--all --accept`) records every unreviewed finding in every
 * collection under one note. The note text is a placeholder that is safe to run but should be
 * replaced with the actual reason.
 */
function acceptCommand(result) {
  const dir = /^[\w@%+=:,./-]+$/.test(result.acceptDir)
    ? result.acceptDir
    : `'${result.acceptDir.replaceAll("'", `'\\''`)}'`;
  // A workspace-scope acknowledgement lives at the output root, which only --all addresses.
  const target = result.scope === "workspace" ? `--all ${dir}` : dir;
  return (
    `node scripts/preflight.mjs ${target} --only ${result.id} ` +
    `--accept --note "why these are fine"`
  );
}

function verdictLines(results, { verbose = false, checksDeclared = null } = {}) {
  const failures = results.filter((r) => r.tier === "FAIL" && r.findings.length);
  const unreviewed = results.filter((r) => r.tier === "ACK" && r.unreviewed.length);
  const failCount = failures.reduce((n, r) => n + r.findings.length, 0);
  const ackCount = unreviewed.reduce((n, r) => n + r.unreviewed.length, 0);
  const infoCount = results.reduce((n, r) => n + (r.tier === "INFO" ? r.findings.length : 0), 0);
  // INFO never blocks, so it is not part of the verdict — but a count nobody can expand is the same
  // as no count, so say where the list is.
  const infoLine =
    infoCount && !verbose
      ? [`${infoCount} INFO finding(s) not listed — re-run with --verbose. INFO never blocks.`]
      : [];

  // Zero checks selected is not a pass. `--scope workspace` selects none today, and "clean" there
  // would say something was looked at.
  if (checksDeclared === 0) return ["no checks were selected, so nothing was checked"];
  if (!failCount && !ackCount) return ["preflight clean", ...infoLine];
  const parts = [];
  if (failCount) parts.push(`${failCount} FAIL finding(s) in ${failures.length} check run(s)`);
  if (ackCount) {
    parts.push(`${ackCount} unreviewed ACK finding(s) in ${unreviewed.length} check run(s)`);
  }
  return [
    parts.join("; "),
    "FAIL blocks. ACK blocks only until each instance is fixed or explicitly accepted " +
      "(preflight --accept), which is what keeps a standing count from turning into wallpaper.",
    ...infoLine,
  ];
}
