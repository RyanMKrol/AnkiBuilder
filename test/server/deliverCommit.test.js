import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startDeckServer } from "../../src/server/index.js";

// The Deliver route's commit half, with a fake deliverer and a fake git: what matters here is the
// ORDER (check, deliver, record, commit) and that a refusal stops before Anki is touched. The git
// logic itself is covered against a real scratch repo in dashboardGit.test.js.

function fakeGit({ ok = true, commitPaths = ["output/x/cards.json"] } = {}) {
  const calls = [];
  const gate = {
    ok,
    branch: "main",
    reasons: [],
    foreign: ok ? [] : [{ path: "src.js", why: "changed outside the dashboard" }],
    commitPaths,
    untrackedLeft: 0,
  };
  return {
    calls,
    repoRoot: "/scratch",
    snapshot: async () => (calls.push("snapshot"), new Map()),
    record: async () => void calls.push("record"),
    recordPaths: async (_before, paths) => void calls.push(["recordPaths", paths]),
    assess: async () => (calls.push("assess"), gate),
    commitAndPush: async (paths) => (
      calls.push("commit"),
      { committed: true, sha: "abc1234", paths, pushed: true }
    ),
  };
}

async function post(url, path) {
  const r = await fetch(url + path, { method: "POST" });
  const text = await r.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    // A 404 is an HTML page, not JSON.
  }
  return { status: r.status, body };
}

async function withServer(opts, fn) {
  const root = mkdtempSync(join(tmpdir(), "deliver-commit-"));
  const { server, url } = await startDeckServer({ port: 0, outputRoot: root, ...opts });
  try {
    return await fn(url, root);
  } finally {
    server.close();
  }
}

const fakeDeliver =
  (log) =>
  async (_root, _sel, { dry }) => {
    log.push(dry ? "deliver-dry" : "deliver");
    return {
      content: [],
      structure: [],
      backupDir: "/b",
      markerWrites: dry ? [] : [{ ok: true, path: "/scratch/output/x/anki-delivered.json" }],
    };
  };

test("a delivery commits and pushes what the dashboard wrote, after Anki has it", async () => {
  const git = fakeGit();
  const log = git.calls;
  await withServer({ git, deliver: fakeDeliver(log), createClient: () => ({}) }, async (url) => {
    const { status, body } = await post(url, "/api/anki/deliver");
    assert.equal(status, 200);
    assert.deepEqual(body.git, {
      committed: true,
      sha: "abc1234",
      paths: ["output/x/cards.json"],
      pushed: true,
    });
  });
  // The delivery is recorded by the paths it reports, never by "everything that changed": it runs
  // for minutes, and someone else's edit in that window is not the dashboard's.
  assert.deepEqual(log, [
    "assess",
    "snapshot",
    "deliver",
    ["recordPaths", ["/scratch/output/x/anki-delivered.json"]],
    "assess",
    "commit",
  ]);
});

test("a delivery that fails partway still records the markers it wrote before failing", async () => {
  const git = fakeGit();
  const failing = async () => {
    git.calls.push("deliver");
    const error = new Error("the second deck refused");
    error.writtenPaths = ["/scratch/output/x/anki-delivered.json"];
    throw error;
  };
  await withServer({ git, deliver: failing, createClient: () => ({}) }, async (url) => {
    const { status, body } = await post(url, "/api/anki/deliver");
    assert.equal(status, 502);
    assert.match(body.error, /second deck refused/);
  });
  assert.deepEqual(git.calls, [
    "assess",
    "snapshot",
    "deliver",
    ["recordPaths", ["/scratch/output/x/anki-delivered.json"]],
  ]);
});

test("the preview reports what would be committed and commits nothing", async () => {
  const git = fakeGit();
  await withServer(
    { git, deliver: fakeDeliver(git.calls), createClient: () => ({}) },
    async (url) => {
      const { body } = await post(url, "/api/anki/deliver?dry=1");
      assert.deepEqual(body.git.commitPaths, ["output/x/cards.json"]);
    },
  );
  assert.ok(!git.calls.includes("commit"));
});

test("a preflight finding is shown with the preview and does not stop the delivery", async () => {
  const log = [];
  const found = {
    ok: true,
    clean: false,
    blocking: 1,
    line: "Preflight (advisory, the delivery is not blocked): 1 finding(s).",
  };
  const preflight = (root) => (log.push(`preflight ${typeof root}`), found);
  await withServer(
    { deliver: fakeDeliver(log), createClient: () => ({}), preflight },
    async (url) => {
      const preview = await post(url, "/api/anki/deliver?dry=1");
      assert.equal(preview.status, 200);
      assert.deepEqual(preview.body.preflight, found);

      const real = await post(url, "/api/anki/deliver");
      assert.equal(real.status, 200, "a finding is advice, not a refusal");
      assert.deepEqual(real.body.preflight, found);
    },
  );
  // Once per request, and on the real run only after the deliverer has answered.
  assert.deepEqual(log, ["deliver-dry", "preflight string", "deliver", "preflight string"]);
});

test("the real audit runs over the served root and reports a FAIL without refusing", async () => {
  const log = [];
  await withServer({ deliver: fakeDeliver(log), createClient: () => ({}) }, async (url, root) => {
    const unit = join(root, "epubs", "book", "chapter-1");
    mkdirSync(unit, { recursive: true });
    const same = {
      id: "same",
      english: "one",
      category: "Numbers",
      target: "一",
      pronunciation: "ichi",
    };
    writeFileSync(
      join(unit, "cards.json"),
      JSON.stringify({ meta: { targetLanguage: "ja", sourceType: "epub" }, items: [same, same] }),
    );
    const preview = await post(url, "/api/anki/deliver?dry=1");
    assert.equal(preview.status, 200);
    assert.equal(preview.body.preflight.clean, false);
    assert.match(preview.body.preflight.line, /card-ids in book/);

    const real = await post(url, "/api/anki/deliver");
    assert.equal(real.status, 200);
  });
  assert.deepEqual(log, ["deliver-dry", "deliver"], "the delivery still went ahead");
});

test("a preflight that throws does not fail the preview or the delivery", async () => {
  const git = fakeGit();
  const preflight = () => {
    throw new Error("the audit fell over");
  };
  await withServer(
    { git, deliver: fakeDeliver(git.calls), createClient: () => ({}), preflight },
    async (url) => {
      const preview = await post(url, "/api/anki/deliver?dry=1");
      assert.equal(preview.status, 200);
      assert.deepEqual(preview.body.preflight, {
        ok: false,
        error: "the audit fell over",
        line: "Preflight could not run: the audit fell over",
      });

      const real = await post(url, "/api/anki/deliver");
      assert.equal(real.status, 200);
      assert.equal(real.body.git.committed, true, "and the commit still happened");
      assert.match(real.body.preflight.line, /could not run/);
    },
  );
  assert.ok(git.calls.includes("deliver") && git.calls.includes("commit"));
});

test("foreign changes refuse the delivery before Anki is touched", async () => {
  const git = fakeGit({ ok: false });
  await withServer(
    { git, deliver: fakeDeliver(git.calls), createClient: () => ({}) },
    async (url) => {
      const { status, body } = await post(url, "/api/anki/deliver");
      assert.equal(status, 409);
      assert.match(body.error, /src\.js \(changed outside the dashboard\)/);
    },
  );
  assert.deepEqual(git.calls, ["assess"]);
});

test("every dashboard write is recorded, so Deliver can tell it from anyone else's", async () => {
  const git = fakeGit();
  await withServer({ git }, async (url) => {
    // Any POST goes through the wrapper, even one that 404s: attribution cannot depend on the
    // route succeeding, because a write that failed halfway still wrote.
    await post(url, "/api/deck/epub/nope/rebuild");
  });
  assert.deepEqual(git.calls, ["snapshot", "record"]);
});

test("two dashboard writes sent together run one at a time, snapshot to record", async () => {
  // Two Mark ready clicks on different cards in one file overlapped (2026-11-03): the second took its
  // snapshot after the first had written but before the first was recorded, found a hash the journal
  // did not know, and marked five Busy People files mixed. Holding the reply does not help when the
  // page does not wait for it. No snapshot may start until the previous write is recorded.
  const git = fakeGit();
  git.record = async () => {
    await new Promise((r) => setTimeout(r, 100));
    git.calls.push("record");
  };
  await withServer({ git }, async (url) => {
    await Promise.all([
      post(url, "/api/deck/epub/nope/rebuild"),
      post(url, "/api/deck/epub/nope/rebuild"),
    ]);
  });
  assert.deepEqual(git.calls, ["snapshot", "record", "snapshot", "record"]);
});

test("a failed dashboard write does not stall the writes queued behind it", async () => {
  const git = fakeGit();
  let first = true;
  git.snapshot = async () => {
    if (first) {
      first = false;
      throw new Error("git status failed");
    }
    git.calls.push("snapshot");
    return new Map();
  };
  await withServer({ git }, async (url) => {
    const a = await post(url, "/api/deck/epub/nope/rebuild");
    assert.equal(a.status, 500);
    const b = await post(url, "/api/deck/epub/nope/rebuild");
    assert.equal(b.status, 404, "the next write still runs");
  });
  assert.deepEqual(git.calls, ["snapshot", "record"]);
});

test("a dashboard write answers only after it is recorded, so a quick second edit cannot race it", async () => {
  // Two quick trims on one card blocked Deliver (2026-10-19): the first answered before its write
  // was recorded, the page sent the second at once, and the second found the file at a hash the
  // journal did not know yet, so it was marked mixed. The reply must wait for the record.
  const git = fakeGit();
  let recorded = false;
  git.record = async () => {
    await new Promise((r) => setTimeout(r, 150));
    recorded = true;
  };
  await withServer({ git }, async (url) => {
    const { status } = await post(url, "/api/deck/epub/nope/rebuild");
    assert.equal(status, 404, "the route still answers, including a 404");
    assert.equal(recorded, true, "but only once the write was recorded");
  });
});
