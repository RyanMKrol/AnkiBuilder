import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "fs";
import { dirname, join, resolve } from "path";
import { tmpdir } from "os";
import { fileURLToPath } from "url";
import { buildDeck } from "../../src/deck/index.js";
import {
  PRE_RESTORE_LABEL,
  checkRestorePackage,
  listSnapshots,
  planRestore,
  restoreBackup,
} from "../../src/anki/restoreBackup.js";

/**
 * Restoring from a backup (scripts/restore-anki-backup.mjs, src/anki/restoreBackup.js).
 *
 * A restore deletes the live deck and then imports the backup, so everything that can be known
 * must be known before the delete. Every test here uses a fake client and tmpdir snapshots built
 * from real packages: nothing reaches AnkiConnect or the owner's anki-backups/ (CLAUDE.md rule 6).
 */

const REPO = resolve(join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
const SCRIPT = join(REPO, "scripts/restore-anki-backup.mjs");
const STAMP = "2026-12-01T10-00-00-000Z";
const NOW = Date.parse("2026-12-20T09:00:00.000Z");

// A real, small .apkg, written by the same builder the decks use.
function writePackage(path, deckName) {
  const dir = dirname(path);
  writeFileSync(join(dir, "clip.mp3"), "clip");
  buildDeck(
    {
      meta: { targetLanguage: "ja" },
      items: [{ id: "c1", english: "Cat", target: "猫", category: "Animals", audio: "clip.mp3" }],
    },
    { outPath: path, audioDir: dir, deckName, now: 1000 },
  );
  rmSync(join(dir, "clip.mp3"));
}

// A snapshot of two decks, as backupManagedDecks leaves it.
function snapshot({ decks = ["Alpha", "Beta: Two"] } = {}) {
  const backupRoot = mkdtempSync(join(tmpdir(), "restore-backup-"));
  const dir = join(backupRoot, STAMP);
  mkdirSync(dir);
  const manifest = decks.map((deck) => {
    const path = join(dir, `${deck.replace(/[^\w.-]+/g, "_")}.apkg`);
    writePackage(path, deck);
    return { deck, path };
  });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ decks: manifest }));
  return { backupRoot, dir, plan: planRestore(backupRoot, STAMP) };
}

// Records every AnkiConnect call in order. `live` is the decks Anki holds now.
function fakeClient({
  profile = "Ryan",
  live = ["Default", "Alpha", "Alpha::Lesson 01", "Beta: Two"],
  exportResult = () => true,
  importPackage = () => true,
} = {}) {
  const events = [];
  return {
    events,
    client: {
      invoke: async (action, params = {}) => {
        if (action === "getActiveProfile") {
          events.push("profile");
          return profile;
        }
        if (action === "deleteDecks") {
          assert.equal(params.cardsToo, true);
          events.push(`delete ${params.decks.join(",")}`);
          return null;
        }
        if (action === "importPackage") {
          events.push(`import ${params.path}`);
          return importPackage(params.path);
        }
        throw new Error(`unexpected invoke ${action}`);
      },
      deckNames: async () => {
        events.push("deckNames");
        return live;
      },
      exportPackage: async (deck, path, includeSched) => {
        assert.equal(includeSched, true, "the pre-restore backup keeps scheduling");
        events.push(`export ${deck}`);
        const ok = exportResult(deck);
        if (ok) writeFileSync(path, `live copy of ${deck}`);
        return ok;
      },
    },
  };
}

const destructive = (events) => events.filter((e) => /^(delete|import) /.test(e));

test("it checks every package, backs up the live decks, and only then deletes and imports", async () => {
  const { backupRoot, plan } = snapshot();
  try {
    const { client, events } = fakeClient();
    const lines = [];
    const result = await restoreBackup({
      client,
      plan,
      backupRoot,
      now: () => NOW,
      log: (m) => lines.push(m),
    });

    const [alpha, beta] = plan;
    assert.deepEqual(events, [
      "profile",
      "deckNames",
      "export Alpha",
      "export Beta: Two",
      "delete Alpha",
      `import ${alpha.path}`,
      "delete Beta: Two",
      `import ${beta.path}`,
    ]);
    // The package checks are disk reads, so they are not client events: they are the log lines
    // that come before anything else was done.
    assert.match(lines[0], /^checked .*Alpha\.apkg: 1 note\(s\)/);
    assert.match(lines[1], /^checked .*Beta_Two\.apkg: 1 note\(s\)/);

    assert.deepEqual(result.restored, ["Alpha", "Beta: Two"]);
    assert.equal(result.profile, "Ryan");
    // The pre-restore snapshot is labelled, so a later delivery never prunes it, and it has the
    // manifest the restore script reads, so it can itself be restored from.
    assert.equal(
      result.preRestoreDir,
      join(backupRoot, `2026-12-20T09-00-00-000Z-${PRE_RESTORE_LABEL}`),
    );
    const manifest = JSON.parse(readFileSync(join(result.preRestoreDir, "manifest.json"), "utf-8"));
    assert.deepEqual(
      manifest.decks.map((d) => d.deck),
      ["Alpha", "Beta: Two"],
    );
    assert.ok(
      lines.some((l) => l.includes(result.preRestoreDir)),
      "and it says where it went",
    );
    assert.ok(listSnapshots(backupRoot).includes(`2026-12-20T09-00-00-000Z-${PRE_RESTORE_LABEL}`));
  } finally {
    rmSync(backupRoot, { recursive: true, force: true });
  }
});

test("a truncated package refuses the whole restore before Anki is asked anything", async () => {
  const { backupRoot, plan } = snapshot();
  try {
    // The second deck's file is cut short, as a backup interrupted mid-write would be.
    const whole = readFileSync(plan[1].path);
    writeFileSync(plan[1].path, whole.subarray(0, Math.floor(whole.length / 2)));

    const { client, events } = fakeClient();
    await assert.rejects(
      () => restoreBackup({ client, plan, backupRoot, now: () => NOW }),
      (error) => {
        assert.match(error.message, /1 backup file\(s\) cannot be restored from/);
        assert.match(error.message, /nothing was deleted/);
        assert.ok(error.message.includes(plan[1].path), "the file is named");
        assert.match(error.message, /cannot be read as an Anki package/);
        assert.ok(!error.message.includes(plan[0].path), "the good file is not");
        return true;
      },
    );
    assert.deepEqual(events, [], "not the first deck either: the plan is checked whole");
    assert.deepEqual(readdirSync(backupRoot), [STAMP], "and no pre-restore snapshot was made");
  } finally {
    rmSync(backupRoot, { recursive: true, force: true });
  }
});

test("an empty file, a missing file and a package with no notes are each refused", async () => {
  const { backupRoot, plan } = snapshot();
  try {
    assert.deepEqual(checkRestorePackage(plan[0].path), { ok: true, notes: 1 });

    writeFileSync(plan[0].path, "");
    assert.match(checkRestorePackage(plan[0].path).problem, /cannot be read as an Anki package/);

    rmSync(plan[0].path);
    assert.deepEqual(checkRestorePackage(plan[0].path), {
      ok: false,
      problem: "the file is missing",
    });

    const empty = checkRestorePackage(plan[1].path, { readPackage: () => ({ totalCards: 0 }) });
    assert.deepEqual(empty, { ok: false, problem: "it holds no notes" });

    const { client, events } = fakeClient();
    await assert.rejects(
      () =>
        restoreBackup({
          client,
          plan: [plan[1]],
          backupRoot,
          readPackage: () => ({ totalCards: 0 }),
        }),
      /it holds no notes/,
    );
    assert.deepEqual(events, []);
  } finally {
    rmSync(backupRoot, { recursive: true, force: true });
  }
});

test("a failed pre-restore backup refuses before any delete", async () => {
  const { backupRoot, plan } = snapshot();
  try {
    // Alpha exports, Beta does not: the backup is all or nothing.
    const { client, events } = fakeClient({ exportResult: (deck) => deck === "Alpha" });
    await assert.rejects(
      () => restoreBackup({ client, plan, backupRoot, now: () => NOW }),
      (error) => {
        assert.match(error.message, /backup failed for "Beta: Two"/);
        assert.match(error.message, /The restore did not start and nothing was deleted/);
        return true;
      },
    );
    assert.deepEqual(destructive(events), []);
  } finally {
    rmSync(backupRoot, { recursive: true, force: true });
  }
});

test("a probe profile refuses before any backup or delete", async () => {
  const { backupRoot, plan } = snapshot();
  try {
    const { client, events } = fakeClient({ profile: "Claude Test Profile" });
    await assert.rejects(
      () => restoreBackup({ client, plan, backupRoot, now: () => NOW }),
      /probe profile "Claude Test Profile".*Nothing was deleted/,
    );
    assert.deepEqual(events, ["profile"]);
    assert.deepEqual(readdirSync(backupRoot), [STAMP]);
  } finally {
    rmSync(backupRoot, { recursive: true, force: true });
  }
});

test("an import that fails stops there and names the deck that is gone and the file holding it", async () => {
  const { backupRoot, plan } = snapshot({ decks: ["Alpha", "Beta: Two", "Gamma"] });
  try {
    const [, beta] = plan;
    const { client, events } = fakeClient({
      live: ["Alpha", "Beta: Two", "Gamma"],
      importPackage: (path) => {
        if (path === beta.path) throw new Error('AnkiConnect "importPackage" failed: bad zip');
        return true;
      },
    });
    let caught;
    await assert.rejects(
      () => restoreBackup({ client, plan, backupRoot, now: () => NOW }),
      (error) => ((caught = error), true),
    );

    const preRestore = join(backupRoot, `2026-12-20T09-00-00-000Z-${PRE_RESTORE_LABEL}`);
    const recovery = join(preRestore, "Beta_Two.apkg");
    assert.equal(caught.deletedDeck, "Beta: Two");
    assert.equal(caught.recoveryPath, recovery);
    assert.equal(caught.preRestoreDir, preRestore);
    assert.deepEqual(caught.restored, ["Alpha"]);
    assert.deepEqual(caught.untouched, ["Gamma"]);
    assert.match(caught.message, /The live deck "Beta: Two" has been DELETED and was not restored/);
    assert.ok(caught.message.includes(recovery), "the message carries the recovery file");
    assert.match(caught.message, /Restored before this: Alpha\./);
    assert.match(caught.message, /Not touched: Gamma\./);
    assert.ok(existsSync(recovery), "and that file is really there");

    assert.equal(events.at(-1), `import ${beta.path}`, "nothing ran after the failure");
    assert.ok(!events.includes("delete Gamma"), "the next deck was not deleted");
  } finally {
    rmSync(backupRoot, { recursive: true, force: true });
  }
});

test("an import AnkiConnect answers false to is a failure, not a restore", async () => {
  const { backupRoot, plan } = snapshot({ decks: ["Alpha"] });
  try {
    const { client } = fakeClient({ importPackage: () => false });
    await assert.rejects(
      () => restoreBackup({ client, plan, backupRoot, now: () => NOW }),
      /nothing was imported.*"Alpha" has been DELETED/,
    );
  } finally {
    rmSync(backupRoot, { recursive: true, force: true });
  }
});

test("a deck that is no longer in Anki is restored without a pre-restore backup", async () => {
  // The ordinary reason to be here: the deck was deleted. There is nothing of it to copy first,
  // and demanding a copy would make the one case a restore exists for impossible.
  const { backupRoot, plan } = snapshot({ decks: ["Alpha"] });
  try {
    const { client, events } = fakeClient({ live: ["Default"] });
    const result = await restoreBackup({ client, plan, backupRoot, now: () => NOW });
    assert.equal(result.preRestoreDir, null);
    assert.deepEqual(result.restored, ["Alpha"]);
    assert.ok(!events.some((e) => e.startsWith("export")));
    assert.deepEqual(readdirSync(backupRoot), [STAMP]);
  } finally {
    rmSync(backupRoot, { recursive: true, force: true });
  }
});

test("under the test runner a restore with no backupRoot refuses before the client is used", async () => {
  const { backupRoot, plan } = snapshot({ decks: ["Alpha"] });
  try {
    const { client, events } = fakeClient();
    await assert.rejects(
      () => restoreBackup({ client, plan }),
      /no backupRoot under the test runner/,
    );
    assert.deepEqual(events, []);
  } finally {
    rmSync(backupRoot, { recursive: true, force: true });
  }
});

test("planRestore narrows to the named decks and refuses a name the snapshot does not hold", () => {
  const { backupRoot } = snapshot();
  try {
    assert.deepEqual(
      planRestore(backupRoot, STAMP, ["Beta: Two"]).map((d) => d.deck),
      ["Beta: Two"],
    );
    assert.throws(() => planRestore(backupRoot, STAMP, ["Nope"]), /not in this snapshot: Nope/);
    assert.throws(() => planRestore(backupRoot, "2020-01-01T00-00-00-000Z"), /no snapshot/);
  } finally {
    rmSync(backupRoot, { recursive: true, force: true });
  }
});

// ── the script: --list and the preview stay read-only ────────────────────────────────────────────

const run = (backupRoot, args) =>
  spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf-8",
    env: { ...process.env, ANKI_BUILDER_BACKUP_ROOT: backupRoot },
  });

test("--list and the preview print the plan and change nothing", () => {
  const { backupRoot, plan } = snapshot();
  try {
    const before = readdirSync(join(backupRoot, STAMP)).sort();

    const list = run(backupRoot, ["--list"]);
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, new RegExp(`${STAMP}\\n  Alpha\\n  Beta: Two`));

    const preview = run(backupRoot, [STAMP]);
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /DELETE live deck "Alpha" \(cards too\), then import/);
    assert.match(preview.stdout, /readable, 1 note\(s\)/);
    assert.match(preview.stdout, /preview only\. Re-run with --yes/);

    assert.deepEqual(readdirSync(backupRoot), [STAMP], "no pre-restore snapshot from a preview");
    assert.deepEqual(readdirSync(join(backupRoot, STAMP)).sort(), before);

    // A preview of a snapshot with a bad file says so, and exits non-zero without --yes too.
    writeFileSync(plan[0].path, "not a zip");
    const bad = run(backupRoot, [STAMP]);
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /CANNOT BE RESTORED: it cannot be read as an Anki package/);
    assert.match(bad.stderr, /1 backup file\(s\) cannot be restored from\. Nothing was deleted/);
  } finally {
    rmSync(backupRoot, { recursive: true, force: true });
  }
});
