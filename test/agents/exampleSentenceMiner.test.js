import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  ROLE_ID,
  DIALOGUE_CAP,
  renderExampleSentenceMinerPrompt,
  assertDialogueEarnsItsPlace,
  assertSectionsAccountedFor,
  mineExampleSentences,
} from "../../src/agents/exampleSentenceMiner.js";

const SECTIONS = ["KEY SENTENCES", "TARGET DIALOGUE"];
const BASE = [{ target: "これ" }, { target: "は" }, { target: "です" }, { target: "ペン" }];
const stub = (payload) => () => JSON.stringify(payload);
const ok = {
  items: [
    {
      id: "ks1",
      target: "これはペンです",
      english: "This is a pen.",
      category: "Everyday Objects",
      source: "key-sentence",
      fromSection: "KEY SENTENCES",
    },
  ],
  sections: [
    { section: "KEY SENTENCES", mined: 1 },
    { section: "TARGET DIALOGUE", mined: 0, note: "every line is a reaction" },
  ],
  skipped: [],
};

function withChapter(fn) {
  const dir = mkdtempSync(join(tmpdir(), "example-miner-"));
  const file = join(dir, "15.xhtml");
  writeFileSync(file, "<h2>KEY SENTENCES</h2>");
  try {
    return fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const dialogueLine = (over = {}) => ({
  id: "d1",
  target: "これはペンです",
  source: "dialogue",
  fromSection: "TARGET DIALOGUE",
  demonstrates: "のまえに in a real utterance",
  ...over,
});

test("the prompt takes Key Sentences without a cap and narrows only the dialogue", () => {
  withChapter((file) => {
    const prompt = renderExampleSentenceMinerPrompt({
      chapterFilePath: file,
      sections: SECTIONS,
      baseItems: BASE,
      targetLanguage: "ja",
    });
    assert.match(prompt, /There is no cap and no sampling here/);
    assert.match(prompt, /At most four lines per dialogue/);
    assert.doesNotMatch(prompt, /\{\{[A-Z_]+\}\}/);
  });
});

test("the prompt says a taught verb in a taught inflection is taught, not only its exact form", () => {
  // Busy People Lesson 23: the miner declined the book's own example たなかさんには あいましたが、
  // やまださんには あいませんでした because only あいます had a card, though the polite past had
  // been taught many lessons earlier. Every card for the chapter's contrast rule was lost with it.
  withChapter((file) => {
    const prompt = renderExampleSentenceMinerPrompt({
      chapterFilePath: file,
      sections: SECTIONS,
      baseItems: BASE,
      earlierItems: [{ target: "いきました", english: "Went." }],
      targetLanguage: "ja",
    });
    // The rule itself arrives through the shared card rules, so every card-writing pass has it.
    assert.match(prompt, /Judge a word and\s+its inflection separately/);
    assert.match(prompt, /a missing exact\s+string proves nothing/);
    // And this prompt ties it to the lists it is actually handed.
    assert.match(prompt, /"Untaught" means the WORD is missing, not its exact form/);
    assert.match(prompt, /あいました/);
  });
});

test("a dialogue line naming no form it uniquely demonstrates is refused", () => {
  // This is exactly what banning the whole dialogue was avoiding: a line taken because it seemed
  // useful. Narrowing the ban only works if the narrowing has teeth.
  assert.throws(
    () => assertDialogueEarnsItsPlace([dialogueLine({ demonstrates: "" })]),
    /name no form they uniquely demonstrate/,
  );
  assert.doesNotThrow(() => assertDialogueEarnsItsPlace([dialogueLine()]));
});

test("a fifth line from one dialogue is refused, however good it is", () => {
  const five = Array.from({ length: DIALOGUE_CAP + 1 }, (_, i) => dialogueLine({ id: `d${i}` }));
  assert.throws(() => assertDialogueEarnsItsPlace(five), /dialogue cap of 4 exceeded/);
  assert.doesNotThrow(() => assertDialogueEarnsItsPlace(five.slice(0, DIALOGUE_CAP)));
});

test("the cap is per dialogue, so two dialogues may each contribute four", () => {
  const items = [
    ...Array.from({ length: 4 }, (_, i) =>
      dialogueLine({ id: `a${i}`, fromSection: "TARGET DIALOGUE" }),
    ),
    ...Array.from({ length: 4 }, (_, i) =>
      dialogueLine({ id: `b${i}`, fromSection: "SPEAKING PRACTICE 1" }),
    ),
  ];
  assert.doesNotThrow(() => assertDialogueEarnsItsPlace(items));
});

test("Key Sentences are not subject to the dialogue rules at all", () => {
  const many = Array.from({ length: 9 }, (_, i) => ({
    id: `k${i}`,
    target: "これはペンです",
    source: "key-sentence",
    fromSection: "KEY SENTENCES",
  }));
  assert.doesNotThrow(() => assertDialogueEarnsItsPlace(many));
});

test("a dialogue that yields nothing is a normal outcome, not a gap", () => {
  withChapter((file) => {
    const { items, sections } = mineExampleSentences({
      chapterFilePath: file,
      sections: SECTIONS,
      baseItems: BASE,
      targetLanguage: "ja",
      runClaude: stub(ok),
    });
    assert.equal(items.length, 1);
    assert.equal(sections.find((s) => s.section === "TARGET DIALOGUE").mined, 0);
    assert.equal(items[0].producedBy, ROLE_ID);
  });
});

test("a section nobody accounted for is rejected", () => {
  assert.throws(
    () =>
      assertSectionsAccountedFor(SECTIONS, { sections: [{ section: "KEY SENTENCES", mined: 1 }] }),
    /did not account for section\(s\): TARGET DIALOGUE/,
  );
  assert.doesNotThrow(() =>
    assertSectionsAccountedFor(SECTIONS, {
      sections: [{ section: "KEY SENTENCES", mined: 1 }],
      skipped: [{ section: "TARGET DIALOGUE", reason: "needs untaught words" }],
    }),
  );
});

// ---------------------------------------------------------------------------------------------
// Titles round-trip through a model with small differences that are not about whether the section
// was read. These are Busy People Book 2's real headings, as `parseHeadings` returns them.
// ---------------------------------------------------------------------------------------------

// Curly quotes, and a space wherever a furigana reading was dropped (行 きます).
const BOOK_2_HEADING = "“Going somewhere to do something” 「 ~ に 行 きます」";

test("a title that comes back with straight quotes and no ruby-gap spaces is the same section", () => {
  assert.doesNotThrow(() =>
    assertSectionsAccountedFor([BOOK_2_HEADING, "KEY SENTENCES"], {
      sections: [
        { section: '"Going somewhere to do something" 「~に行きます」', mined: 2 },
        { section: "Key Sentences", mined: 1 },
      ],
    }),
  );
  // And a title that really is missing is still named, in the book's own spelling.
  assert.throws(
    () =>
      assertSectionsAccountedFor([BOOK_2_HEADING, "KEY SENTENCES"], {
        sections: [{ section: "KEY SENTENCES", mined: 1 }],
      }),
    /did not account for section\(s\): “Going somewhere to do something” 「 ~ に 行 きます」/,
  );
});

test("a heading the chapter repeats is listed once in the prompt and accounted for once", () => {
  // Book 2 prints VOCABULARY seven to nine times a chapter. Listed nine times under a rule that
  // every listed section appears exactly once, it could not be answered honestly.
  const sections = [
    "VOCABULARY",
    "NOTES",
    BOOK_2_HEADING,
    "VOCABULARY",
    "Vocabulary",
    "NOTES",
    "VOCABULARY",
  ];
  withChapter((file) => {
    let prompt = null;
    const result = mineExampleSentences({
      chapterFilePath: file,
      sections,
      baseItems: BASE,
      targetLanguage: "ja",
      runClaude: (text) => {
        prompt = text;
        return JSON.stringify({
          items: [],
          sections: [
            { section: "VOCABULARY", mined: 0 },
            { section: '"Going somewhere to do something" 「~に行きます」', mined: 0 },
          ],
          skipped: [{ section: "NOTES", reason: "prose, no model sentences" }],
        });
      },
    });
    const listed = JSON.parse(prompt.slice(prompt.lastIndexOf("\n[")));
    assert.deepEqual(listed, ["VOCABULARY", "NOTES", BOOK_2_HEADING]);
    assert.match(prompt, /A heading the chapter prints more than once is listed once/);
    assert.equal(result.sections.length, 2, "the reply's own accounting is returned untouched");
  });
});

test("naming a repeated heading more than once is not refused", () => {
  assert.doesNotThrow(() =>
    assertSectionsAccountedFor(["VOCABULARY", "VOCABULARY"], {
      sections: [
        { section: "VOCABULARY", mined: 0 },
        { section: "VOCABULARY", mined: 0 },
      ],
    }),
  );
  assert.throws(
    () => assertSectionsAccountedFor(["VOCABULARY", "VOCABULARY"], { sections: [] }),
    /did not account for section\(s\): VOCABULARY\./,
    "and a repeated heading nobody named is reported once, not once per occurrence",
  );
});

test("one dialogue named two ways is one dialogue, with one cap", () => {
  const five = [
    ...Array.from({ length: 3 }, (_, i) =>
      dialogueLine({ id: `a${i}`, fromSection: "“Dialogue”" }),
    ),
    ...Array.from({ length: 2 }, (_, i) =>
      dialogueLine({ id: `b${i}`, fromSection: '"Dialogue"' }),
    ),
  ];
  assert.throws(
    () => assertDialogueEarnsItsPlace(five),
    /dialogue cap of 4 exceeded: “Dialogue” \(5\)/,
  );
});

test("a sentence using an untaught word is reported, not dropped", () => {
  withChapter((file) => {
    const { items, unteachable } = mineExampleSentences({
      chapterFilePath: file,
      sections: SECTIONS,
      baseItems: BASE,
      targetLanguage: "ja",
      runClaude: stub({
        ...ok,
        items: [
          ...ok.items,
          {
            id: "x",
            target: "これはとけいです",
            source: "key-sentence",
            fromSection: "KEY SENTENCES",
          },
        ],
      }),
    });
    assert.equal(items.length, 2);
    assert.deepEqual(
      unteachable.map((u) => u.residue),
      ["とけい"],
    );
  });
});
