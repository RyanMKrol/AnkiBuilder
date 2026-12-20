#!/usr/bin/env node
// Restore deck(s) into a running Anki from an anki-backups/<stamp>/ snapshot (written WITH scheduling
// by deliver-to-anki.mjs before every real delivery, or on demand by backup-anki-decks.mjs).
//
// A restore must DELETE the live deck first, then import the backup .apkg. Importing over a live
// deck does NOT overwrite existing notes' scheduling or content — it looks like it worked and
// restores nothing. That non-obvious two-step is exactly why this script exists.
//
// Usage:
//   node scripts/restore-anki-backup.mjs --list
//       show every snapshot and the decks inside it, newest first
//   node scripts/restore-anki-backup.mjs <stamp> [deckName ...]
//       preview the restore plan for a snapshot (all its decks, or just the named ones), and
//       check that each backup file can be read. Touches nothing.
//   node scripts/restore-anki-backup.mjs <stamp> [deckName ...] --yes
//       actually restore: delete each live deck (cards too), then import its backup .apkg
//
// Before the first delete, --yes checks that every backup file in the plan is a readable package
// with notes in it, refuses a probe profile ("Testing", "Claude Test Profile"), and backs up the
// live decks it is about to delete into anki-backups/<now>-pre-restore/. If any of the three
// fails, nothing is deleted. If an import fails after its deck was deleted, the script stops and
// prints the pre-restore file that holds that deck.
//
// Anki must be open with the AnkiConnect add-on. After a restore, do NOT sync blindly: if the bad
// state already reached AnkiWeb, choose "Upload to AnkiWeb" so the restored local copy wins.
//
// The logic lives in src/anki/restoreBackup.js; this file reads arguments and prints.
import { resolve } from "path";
import { createAnkiConnect } from "../src/anki/ankiConnect.js";
import { checkScriptArgs } from "../src/cli/scriptArgs.js";
import {
  checkRestorePlan,
  listSnapshots,
  planRestore,
  restoreBackup,
  snapshotDecks,
} from "../src/anki/restoreBackup.js";

const backupRoot = resolve(process.env.ANKI_BUILDER_BACKUP_ROOT || "anki-backups");
const args = process.argv.slice(2);
// An unknown flag stops the run here, before AnkiConnect is contacted.
checkScriptArgs(args, { script: import.meta.url, flags: ["--yes", "--list"] });
const yes = args.includes("--yes");
const positional = args.filter((a) => !a.startsWith("--"));

if (args.includes("--list")) {
  const stamps = listSnapshots(backupRoot);
  if (stamps.length === 0) {
    console.log(`no snapshots under ${backupRoot}`);
    process.exit(0);
  }
  for (const stamp of stamps) {
    console.log(stamp);
    for (const { deck } of snapshotDecks(backupRoot, stamp)) console.log(`  ${deck}`);
  }
  process.exit(0);
}

const stamp = positional[0];
if (!stamp) {
  console.error("usage: restore-anki-backup.mjs --list | <stamp> [deckName ...] [--yes]");
  process.exit(1);
}

let plan;
try {
  plan = planRestore(backupRoot, stamp, positional.slice(1));
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

// The plan, with each backup file read from disk. Nothing here contacts Anki.
console.log(`restore plan from ${stamp}:`);
const checked = checkRestorePlan(plan);
for (const d of checked) {
  console.log(`  DELETE live deck "${d.deck}" (cards too), then import ${d.path}`);
  console.log(d.ok ? `    readable, ${d.notes} note(s)` : `    ✗ CANNOT BE RESTORED: ${d.problem}`);
  if (d.fromFilename) {
    console.log(
      `    ⚠ pre-manifest snapshot: deck name derived from the filename — verify it matches the live deck exactly`,
    );
  }
}
const unusable = checked.filter((d) => !d.ok);
if (unusable.length) {
  console.error(
    `\n${unusable.length} backup file(s) cannot be restored from. Nothing was deleted. Pick ` +
      `another snapshot (--list), or name only the decks whose files are readable.`,
  );
  process.exit(1);
}
if (!yes) {
  console.log(
    "\npreview only. Re-run with --yes to restore: that backs up the live deck(s), then DELETES them, then imports.",
  );
  process.exit(0);
}

let result;
try {
  result = await restoreBackup({
    client: createAnkiConnect(),
    plan,
    backupRoot,
    log: (m) => console.log(`  ${m}`),
  });
} catch (e) {
  console.error(`\nrestore stopped: ${e.message}`);
  if (e.preRestoreDir) console.error(`pre-restore backup: ${e.preRestoreDir}`);
  process.exit(1);
}

console.log(`\nAnki profile: ${result.profile}`);
for (const deck of result.restored) console.log(`✓ restored "${deck}"`);
if (result.preRestoreDir) {
  console.log(`the decks as they were just before this restore: ${result.preRestoreDir}`);
}
console.log(
  '\ndone. If the bad state had already synced to AnkiWeb, sync now and choose "Upload to AnkiWeb" so this restored copy wins.',
);
