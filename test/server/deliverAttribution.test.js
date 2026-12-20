import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { startDeckServer } from "../../src/server/index.js";
import { createDashboardGit } from "../../src/server/dashboardGit.js";
import { deliverToAnki, deliveryWrittenPaths } from "../../src/anki/deliver.js";
import { noteTypeSpec } from "../../src/deck/collection.js";
import { scratchRepo } from "../support/scratchRepo.js";

// What Deliver commits, against a real scratch repo. A delivery takes minutes, and an agent session
// can edit a tracked file in the same checkout while it runs. That edit must not be committed and
// pushed as "what Deliver shipped": only the files the delivery reports having written are the
// dashboard's, and anything else that changed in the window blocks the commit like any outside edit.

const MARKER = "output/courses/my-course/anki-delivered.json";

async function post(url, path) {
  const r = await fetch(url + path, { method: "POST" });
  return { status: r.status, body: await r.json() };
}

async function withDashboard(work, deliver, fn) {
  const git = createDashboardGit({ repoRoot: work });
  const { server, url } = await startDeckServer({
    port: 0,
    outputRoot: join(work, "output"),
    git,
    deliver,
    createClient: () => ({}),
  });
  try {
    return await fn(url, git);
  } finally {
    server.close();
  }
}

// A deliverer that writes the marker and reports it, as the real one does, and optionally lets
// something else happen in the checkout while it "runs".
const fakeDeliver =
  (work, { meanwhile = () => {}, fail = false } = {}) =>
  async (_root, _sel, { dry }) => {
    const report = { content: [], structure: [], backupDir: "/b", markerWrites: [] };
    if (dry) return report;
    const path = join(work, MARKER);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ ankiParent: "My Course", at: Date.now() }) + "\n");
    report.markerWrites.push({ deck: "course:my-course", ok: true, path });
    meanwhile();
    if (fail) {
      const error = new Error("the next deck refused");
      error.writtenPaths = deliveryWrittenPaths(report);
      throw error;
    }
    return report;
  };

const remoteFile = (remote, path) =>
  execFileSync("git", ["show", `main:${path}`], { cwd: remote, encoding: "utf-8" });

test("the delivered marker is committed and pushed, and nothing else", async () => {
  const { work, remote, git } = scratchRepo();
  await withDashboard(work, fakeDeliver(work), async (url) => {
    const { status, body } = await post(url, "/api/anki/deliver");
    assert.equal(status, 200);
    assert.equal(body.git.committed, true, JSON.stringify(body.git));
    assert.equal(body.git.pushed, true);
    assert.deepEqual(body.git.paths, [MARKER]);
  });
  assert.equal(git("status", "--porcelain"), "");
  assert.match(remoteFile(remote, MARKER), /My Course/);
});

test("a tracked file edited by someone else DURING the delivery is not committed", async () => {
  const { work, remote, git } = scratchRepo();
  const head = git("rev-parse", "HEAD");
  const sessionEdit = () => writeFileSync(join(work, "src.js"), "export const session = 1;\n");

  await withDashboard(work, fakeDeliver(work, { meanwhile: sessionEdit }), async (url, dg) => {
    const { status, body } = await post(url, "/api/anki/deliver");
    assert.equal(status, 200, "Anki has the delivery, so the request did not fail");
    assert.equal(body.git.committed, false);
    assert.match(body.git.error, /src\.js \(changed outside the dashboard\)/);

    // Nothing was committed or pushed, and the session's edit is still only in the working tree.
    assert.equal(git("rev-parse", "HEAD"), head);
    assert.equal(remoteFile(remote, "src.js"), "export {};\n");

    // Afterwards it reads as foreign, exactly as an edit made between two deliveries would, while
    // the marker is still the dashboard's.
    const gate = await dg.assess();
    assert.deepEqual(
      gate.foreign.map((f) => f.path),
      ["src.js"],
    );
    assert.deepEqual(gate.commitPaths, [MARKER]);

    // So the next click refuses before Anki is touched, naming the file.
    const again = await post(url, "/api/anki/deliver");
    assert.equal(again.status, 409);
    assert.match(again.body.error, /src\.js/);

    // Once the session commits its own work, the marker goes out with the next delivery.
    git("commit", "--quiet", "-m", "session work", "--", "src.js");
    git("push", "--quiet");
    const third = await post(url, "/api/anki/deliver");
    assert.equal(third.body.git.committed, true, JSON.stringify(third.body.git));
    assert.deepEqual(third.body.git.paths, [MARKER]);
  });
  assert.equal(remoteFile(remote, "src.js"), "export const session = 1;\n");
  const delivery = git("log", "-1", "--name-only", "--format=%s");
  assert.match(delivery, /^Dashboard: keep what Deliver to Anki shipped \(1 file\)/);
  assert.ok(!delivery.includes("src.js"), "the delivery commit never carried the session's file");
});

test("a delivery that fails partway keeps the markers it wrote as the dashboard's", async () => {
  const { work } = scratchRepo();
  const sessionEdit = () => writeFileSync(join(work, "src.js"), "export const session = 1;\n");
  await withDashboard(
    work,
    fakeDeliver(work, { meanwhile: sessionEdit, fail: true }),
    async (url, dg) => {
      const { status } = await post(url, "/api/anki/deliver");
      assert.equal(status, 502);
      const gate = await dg.assess();
      assert.deepEqual(gate.commitPaths, [MARKER], "the finished deck's marker is not foreign");
      assert.deepEqual(
        gate.foreign.map((f) => f.path),
        ["src.js"],
      );
    },
  );
});

// ── the real deliverer, inside a scratch repo ────────────────────────────────────────────────────

const SPEC = noteTypeSpec("ja");
const COURSE = "output/courses/my-course";

function courseFiles() {
  const cards = {
    meta: {
      targetLanguage: "ja",
      sourceType: "manual",
      reviewed: true,
      done: true,
      chapterNumber: 1,
      chapterLabel: "Lesson 1",
      courseSlug: "my-course",
    },
    items: [{ id: "cat", target: "猫", english: "Cat", category: "Animals", audio: "cat.mp3" }],
  };
  return {
    [`${COURSE}/course.json`]: JSON.stringify({ name: "My Course", targetLanguage: "ja" }),
    [`${COURSE}/lesson-0/cards.json`]: JSON.stringify(cards),
    [`${COURSE}/lesson-0/corpus.json`]: JSON.stringify(cards),
    [`${COURSE}/lesson-0/audio/cat.mp3`]: "not really an mp3",
  };
}

function liveClient() {
  const notes = [];
  return {
    version: async () => 6,
    sync: async () => {},
    exportPackage: async () => notes.length > 0,
    deckNames: async () => ["My Course", "My Course::Lesson 01"],
    createDeck: async () => {},
    modelNames: async () => [SPEC.modelName],
    modelFieldNames: async () => [...SPEC.fields],
    modelTemplates: async () =>
      Object.fromEntries(SPEC.templates.map((t) => [t.name, { Front: t.qfmt, Back: t.afmt }])),
    modelStyling: async () => ({ css: SPEC.css }),
    findCards: async () => [],
    getDecks: async () => ({}),
    cardsInfo: async () => [],
    findNotes: async () => notes.map((n) => n.noteId),
    notesInfo: async (ids) => notes.filter((n) => ids.includes(n.noteId)),
    addNote: async (n) => {
      const noteId = notes.length + 1;
      notes.push({
        noteId,
        tags: n.tags,
        cards: [],
        // Deliberately stale, so the second delivery has a field to update.
        fields: Object.fromEntries(SPEC.fields.map((f) => [f, { value: "" }])),
      });
      return noteId;
    },
    addTags: async () => {},
    updateNoteFields: async () => {},
    storeMediaFile: async () => {},
    invoke: async () => {},
  };
}

test("deliverToAnki changes no file under the output root that its report does not name", async () => {
  // The dashboard attributes to itself only what deliveryWrittenPaths(report) lists. If a delivery
  // ever starts writing another file under the output root (a sidecar, a cache, a log) without
  // reporting it, that file reads as someone else's edit and the owner's NEXT delivery is refused.
  // This fails first: report the new file in deliveryWrittenPaths, or write it somewhere else.
  const { work, git } = scratchRepo({ files: courseFiles() });
  const backupRoot = mkdtempSync(join(tmpdir(), "deliver-attribution-backup-"));
  const client = liveClient();
  const changed = () =>
    git("status", "--porcelain=v1", "-z", "--untracked-files=all")
      .split("\0")
      .filter(Boolean)
      .map((entry) => entry.slice(3))
      .sort();
  const reported = (report) =>
    deliveryWrittenPaths(report)
      .map((p) => relative(resolve(work), resolve(p)))
      .sort();

  try {
    // A first delivery CREATES the marker: an untracked file the report must name.
    const first = await deliverToAnki(join(work, "output"), "all", {
      client,
      backupRoot,
      sync: false,
    });
    assert.equal(first.content[0].added, 1);
    assert.deepEqual(reported(first), [MARKER]);
    assert.deepEqual(changed(), reported(first));

    // Committed, the marker is a tracked file, and the second delivery MODIFIES it.
    git("add", "--", MARKER);
    git("commit", "--quiet", "-m", "first delivery");
    const before = readFileSync(join(work, MARKER), "utf-8");
    await new Promise((r) => setTimeout(r, 5)); // lastDeliveredAt has millisecond resolution
    const second = await deliverToAnki(join(work, "output"), "all", {
      client,
      backupRoot,
      sync: false,
    });
    assert.equal(second.content[0].updated, 1);
    assert.notEqual(readFileSync(join(work, MARKER), "utf-8"), before);
    assert.deepEqual(changed(), reported(second));
  } finally {
    rmSync(backupRoot, { recursive: true, force: true });
  }
});
