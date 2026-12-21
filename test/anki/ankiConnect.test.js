import test from "node:test";
import assert from "node:assert";
import { createAnkiConnect } from "../../src/anki/ankiConnect.js";
import { clearInterval, setInterval } from "node:timers";

// A fake fetch that records the request and returns a canned AnkiConnect envelope.
function fakeFetch(envelope, { ok = true, status = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    return { ok, status, json: async () => envelope };
  };
  return { fetchImpl, calls };
}

test("invoke posts {action, version, params} and returns result", async () => {
  const { fetchImpl, calls } = fakeFetch({ result: 6, error: null });
  const anki = createAnkiConnect({ fetchImpl });
  const v = await anki.version();
  assert.equal(v, 6);
  assert.equal(calls[0].url, "http://127.0.0.1:8765");
  assert.deepEqual(calls[0].body, { action: "version", version: 6, params: {} });
});

test("typed helpers send the right action + params", async () => {
  const { fetchImpl, calls } = fakeFetch({ result: [1, 2], error: null });
  const anki = createAnkiConnect({ fetchImpl });

  await anki.updateNoteFields(42, { English: "Hi" });
  assert.deepEqual(calls.at(-1).body.params, { note: { id: 42, fields: { English: "Hi" } } });

  await anki.modelFieldAdd("AnkiBuilder ja", "Note", 5);
  assert.deepEqual(calls.at(-1).body.params, {
    modelName: "AnkiBuilder ja",
    fieldName: "Note",
    index: 5,
  });

  await anki.updateModelStyling("AnkiBuilder ja", ".card{}");
  assert.deepEqual(calls.at(-1).body.params, { model: { name: "AnkiBuilder ja", css: ".card{}" } });

  await anki.deleteNotes([7, 8]);
  assert.deepEqual(calls.at(-1).body.params, { notes: [7, 8] });

  // cardsToo is passed straight through with NO default, and the caller has to decide it.
  //
  // This assertion used to read `cardsToo: false` and call that default "the safety property, not a
  // detail". It was neither. Anki has refused deleteDecks with cardsToo:false since 2.1.28 — the
  // call fails with "it's not possible to delete decks without deleting cards as well" — so the
  // safety net was a request that could only ever throw. The test passed anyway, because it asserts
  // against a mock, and a mock accepts a value the real server rejects. That is the failure mode to
  // watch for here: this file can only prove what we SEND, never what Anki does with it.
  //
  // The guarantee now lives where it can actually hold: the caller counts the cards in the deck and
  // refuses if the count is not zero. See retire-nihongo-course.mjs in git history (c3f200d).
  await anki.deleteDecks(["Old Course"], true);
  assert.deepEqual(calls.at(-1).body.params, { decks: ["Old Course"], cardsToo: true });

  await anki.exportPackage("Deck::Sub", "/tmp/x.apkg");
  assert.deepEqual(calls.at(-1).body.params, {
    deck: "Deck::Sub",
    path: "/tmp/x.apkg",
    includeSched: true,
  });

  await anki.addTags([1, 2], "abid:hello");
  assert.deepEqual(calls.at(-1).body.params, { notes: [1, 2], tags: "abid:hello" });

  await anki.sync();
  assert.deepEqual(calls.at(-1).body, { action: "sync", version: 6, params: {} });
});

test("invoke throws when AnkiConnect returns an error", async () => {
  const { fetchImpl } = fakeFetch({ result: null, error: "model was not found" });
  const anki = createAnkiConnect({ fetchImpl });
  await assert.rejects(() => anki.modelFieldNames("Nope"), /model was not found/);
});

test("invoke throws on non-OK HTTP", async () => {
  const { fetchImpl } = fakeFetch({}, { ok: false, status: 500 });
  const anki = createAnkiConnect({ fetchImpl });
  await assert.rejects(() => anki.version(), /HTTP 500/);
});

test("invoke wraps an unreachable endpoint with a helpful message", async () => {
  const fetchImpl = async () => {
    throw new Error("ECONNREFUSED");
  };
  const anki = createAnkiConnect({ fetchImpl });
  await assert.rejects(() => anki.version(), /unreachable.*ECONNREFUSED/s);
});

// ---------------------------------------------------------------------------
// The un-injected client. Its default is the real fetch against port 8765, which on the owner's
// machine is the live collection, so under a test context it must refuse before anything is sent.
// ---------------------------------------------------------------------------

// Swap the global fetch for one that fails the test if anything reaches it, and always put the real
// one back. No test in this file ever lets a request leave the process.
async function withForbiddenFetch(fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (...args) => {
    calls.push(args);
    throw new Error("a test reached the real fetch");
  };
  try {
    await fn();
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(calls, [], "the real fetch must never be called from a test");
}

test("building a default client is harmless: nothing is sent until a call is made", async () => {
  await withForbiddenFetch(async () => {
    const anki = createAnkiConnect();
    assert.equal(anki.endpoint, "http://127.0.0.1:8765");
  });
});

test("a client with no fetchImpl refuses under the test runner, before any network call", async () => {
  await withForbiddenFetch(async () => {
    const anki = createAnkiConnect();
    await assert.rejects(() => anki.version(), /refusing to send AnkiConnect "version"/);
    await assert.rejects(() => anki.invoke("deleteNotes", { notes: [1] }), /live Anki collection/);
    // A different endpoint is still the real fetch, so it is still refused.
    const elsewhere = createAnkiConnect({ endpoint: "http://127.0.0.1:9999" });
    await assert.rejects(() => elsewhere.sync(), /Pass a fake fetchImpl/);
  });
});

test("an injected fetchImpl is never refused", async () => {
  await withForbiddenFetch(async () => {
    const { fetchImpl, calls } = fakeFetch({ result: ["Default"], error: null });
    const anki = createAnkiConnect({ fetchImpl });
    assert.deepEqual(await anki.deckNames(), ["Default"]);
    assert.equal(calls.length, 1);
  });
});

test("the refusal has its own opt-in, separate from the model one", async () => {
  const previous = {
    anki: process.env.ANKI_BUILDER_ALLOW_ANKICONNECT_IN_TESTS,
    llm: process.env.ANKI_BUILDER_ALLOW_LLM_IN_TESTS,
  };
  const restore = (name, value) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  // The stand-in for the global fetch answers like an AnkiConnect, so "allowed" is observable
  // without anything leaving the process.
  const real = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url) => {
    sent.push(url);
    return { ok: true, status: 200, json: async () => ({ result: 6, error: null }) };
  };
  try {
    delete process.env.ANKI_BUILDER_ALLOW_ANKICONNECT_IN_TESTS;
    process.env.ANKI_BUILDER_ALLOW_LLM_IN_TESTS = "1";
    await assert.rejects(() => createAnkiConnect().version(), /refusing to send AnkiConnect/);
    assert.deepEqual(sent, [], "the model opt-in must not open AnkiConnect");

    process.env.ANKI_BUILDER_ALLOW_ANKICONNECT_IN_TESTS = "1";
    assert.equal(await createAnkiConnect().version(), 6);
    assert.deepEqual(sent, ["http://127.0.0.1:8765"]);
  } finally {
    globalThis.fetch = real;
    restore("ANKI_BUILDER_ALLOW_ANKICONNECT_IN_TESTS", previous.anki);
    restore("ANKI_BUILDER_ALLOW_LLM_IN_TESTS", previous.llm);
  }
});

// A call Anki never answers (a modal dialog open in Anki) must end, or a delivery hangs forever and
// the dashboard stays locked behind it. The fake honours the abort signal the way fetch does.
function hangingFetch() {
  const seen = [];
  const fetchImpl = (_url, opts) =>
    new Promise((_resolve, reject) => {
      seen.push(opts.signal);
      // AbortSignal.timeout's timer does not hold the process open (a real request's socket does),
      // so the fake keeps one ref'd timer alive until the abort lands.
      const keepAlive = setInterval(() => {}, 1000);
      opts.signal.addEventListener("abort", () => {
        clearInterval(keepAlive);
        reject(opts.signal.reason);
      });
    });
  return { fetchImpl, seen };
}

test("a call Anki never answers times out with an error that names the action", async () => {
  const { fetchImpl, seen } = hangingFetch();
  const anki = createAnkiConnect({ fetchImpl, timeoutMs: 20 });
  await assert.rejects(anki.deckNames(), /AnkiConnect "deckNames" got no answer within 0s/);
  assert.ok(seen[0] instanceof AbortSignal);
});

test("sync and exportPackage get the longer limit, every other action the short one", async () => {
  const { fetchImpl } = hangingFetch();
  const anki = createAnkiConnect({ fetchImpl, timeoutMs: 20, slowTimeoutMs: 300 });
  const slow = anki.sync();
  const settled = await Promise.race([
    slow.then(
      () => "settled",
      () => "settled",
    ),
    new Promise((r) => setTimeout(() => r("still waiting"), 80)),
  ]);
  assert.equal(settled, "still waiting");
  await assert.rejects(anki.version(), /AnkiConnect "version" got no answer/);
  await assert.rejects(slow, /AnkiConnect "sync" got no answer/);
});

test("an unreachable Anki still reports as unreachable, not as a timeout", async () => {
  const anki = createAnkiConnect({
    fetchImpl: async () => {
      throw new TypeError("fetch failed");
    },
  });
  await assert.rejects(anki.version(), /AnkiConnect unreachable at .*fetch failed/);
});
