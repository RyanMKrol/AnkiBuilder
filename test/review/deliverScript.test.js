import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { DELIVER_SCRIPT } from "../../src/review/clientScripts.js";

// What the owner actually sees when they click Deliver to Anki. The script is a string the page
// inlines, so it is run here against a stand-in page: one button, one status span, a fetch that
// answers the preview and then the real run, and a confirm dialog that records what it was shown.

const content = (over = {}) => ({ updated: 0, added: 0, ambiguous: [], ...over });
const report = (over = {}) => ({
  content: [content()],
  structure: [{ model: "AnkiBuilder ja", addedFields: [] }],
  backupDir: "/backups/x",
  ...over,
});

async function clickDeliver({ preview, done = report(), confirm = true }) {
  const statuses = [];
  const confirms = [];
  const alerts = [];
  const posts = [];
  let click;
  const button = { disabled: false, addEventListener: (_event, fn) => (click = fn) };
  const status = {
    set textContent(value) {
      statuses.push(value);
    },
  };
  const answer = (body) => ({
    ok: !body.error,
    status: body.error ? 502 : 200,
    json: async () => body,
  });
  vm.runInNewContext(DELIVER_SCRIPT, {
    document: {
      querySelectorAll: (selector) => (selector === "button.deliver-anki" ? [button] : [status]),
    },
    window: {
      confirm: (message) => (confirms.push(message), confirm),
      alert: (message) => alerts.push(message),
    },
    fetch: async (url) => {
      posts.push(url);
      return answer(url.includes("dry=1") ? preview : done);
    },
  });
  await click();
  return { statuses, confirms, alerts, posts, button, last: statuses.at(-1) };
}

test("the preview is shown in the confirm dialog, and confirming delivers", async () => {
  const page = await clickDeliver({
    preview: report({ content: [content({ updated: 2, added: 3 })] }),
    done: report({ content: [content({ updated: 2, added: 3 })], syncedAfter: true }),
  });
  assert.deepEqual(page.posts, ["/api/anki/deliver?dry=1", "/api/anki/deliver"]);
  assert.match(page.confirms[0], /2 fields updated, 3 cards added/);
  assert.match(page.last, /^Delivered\. 2 fields updated, 3 cards added/);
  assert.equal(page.button.disabled, false);
});

test("cancelling the dialog delivers nothing", async () => {
  const page = await clickDeliver({ preview: report(), confirm: false });
  assert.deepEqual(page.posts, ["/api/anki/deliver?dry=1"]);
  assert.equal(page.last, "Cancelled.");
});

test("a refused preview is shown in full and nothing is delivered", async () => {
  // The missing-clip refusal lists one card per line, which the one-line status would cut off.
  const refusal =
    "1 card(s) this delivery would add or update name an audio clip that is not on disk.\n" +
    "- Pets::Lesson 01: dog (dog.mp3)";
  const page = await clickDeliver({ preview: { error: refusal } });
  assert.deepEqual(page.posts, ["/api/anki/deliver?dry=1"], "the real run was never sent");
  assert.equal(page.confirms.length, 0, "and there was nothing to confirm");
  assert.deepEqual(page.alerts, [refusal]);
  assert.match(page.last, /^Failed: 1 card\(s\)/);
  assert.equal(page.button.disabled, false, "the button is usable again");
});

test("a card that landed without its clip is never silent in the summary", async () => {
  const landed = report({
    content: [content({ added: 2, addedWithoutAudio: 1, updatedWithoutAudio: 1 })],
  });
  const page = await clickDeliver({ preview: report(), done: landed });
  assert.match(page.last, /2 WITHOUT their audio clip \(the file was missing\)/);
});

test("the preflight line is shown in the dialog and never takes the button away", async () => {
  const line = "Preflight (advisory, the delivery is not blocked): 2 finding(s). book: 2 FAIL.";
  const page = await clickDeliver({
    preview: report({ preflight: { ok: true, clean: false, blocking: 2, line } }),
    done: report({ preflight: { ok: true, clean: false, blocking: 2, line } }),
  });
  assert.ok(page.confirms[0].includes(line), "the owner reads it before confirming");
  assert.match(page.confirms[0], /Proceed\?$/, "and is still asked the same question");
  assert.deepEqual(
    page.posts,
    ["/api/anki/deliver?dry=1", "/api/anki/deliver"],
    "confirming delivers, findings or not",
  );
  assert.ok(page.last.includes(line), "and the result repeats it");
  assert.equal(page.button.disabled, false);
});

test("a clean preflight is one short line, and an absent one says nothing", async () => {
  const clean = await clickDeliver({
    preview: report({ preflight: { ok: true, clean: true, line: "Preflight clean." } }),
  });
  assert.match(clean.confirms[0], /\n\nPreflight clean\.\n\n/);

  const absent = await clickDeliver({ preview: report() });
  assert.doesNotMatch(absent.confirms[0], /Preflight/);
  assert.doesNotMatch(absent.last, /Preflight|undefined/);
});

test("a preflight that could not run is shown as that, and the delivery still goes ahead", async () => {
  const failed = { ok: false, error: "boom", line: "Preflight could not run: boom" };
  const page = await clickDeliver({ preview: report({ preflight: failed }) });
  assert.ok(page.confirms[0].includes("Preflight could not run: boom"));
  assert.equal(page.posts.length, 2);
});
