import test from "node:test";
import assert from "node:assert/strict";
import { join } from "path";
import { ACCEPTED_FILENAME, ALL_CHECKS, audit } from "../../src/audit/index.js";
import { unspelledLargeKana } from "../../src/audit/checks/romanization.js";
import { makeOutputRoot, writeUnit, writeRaw, card } from "./fixture.js";

/**
 * The small-kana check: a large や/ゆ/よ after an i-column kana that the card's own romaji does not
 * spell out, which is what a scanned book's OCR leaves behind when it reads ょ as よ.
 */

const ID = "small-kana";

// Lesson 16 of Japanese for Busy People as it was built on 2026-08-19, before the gate 1
// corrections: the eight cards whose kana had lost a small ょ or ゅ. Copied from that unit's
// pre-correction backup. Each line: the damaged target, its romaji, and (in the comment) the word
// that was meant with its English.
const LESSON_16_DAMAGED = [
  ["isshoni", "いっしよに", "issho ni"], // いっしょに, "together"
  ["tabemashou-vocab", "たべましよう", "tabemashō"], // たべましょう, "let's eat"
  ["chotto-decline", "ちよつと", "chotto"], // ちょっと, "well, it's a bit..." (a polite refusal)
  ["ikimashou-vocab", "いきましよう", "ikimashō"], // いきましょう, "let's go"
  [
    "ks2-eiga",
    "しゆうまつにいっしよにえいがをみませんか",
    "shūmatsu ni issho ni eiga o mimasen ka",
  ], // しゅうまつにいっしょにえいがをみませんか, "shall we see a movie together on the weekend?"
  ["ks3-ikimashou", "いっしよにいきましよう", "issho ni ikimashō"], // いっしょにいきましょう, "let's go together"
  ["aimashou", "あいましよう", "aimashō"], // あいましょう, "let's meet"
  ["shokuji-shimasu", "しよくじをします", "shokuji o shimasu"], // しょくじをします, "have a meal"
];

// The same chapter's two other damaged cards. The romaji was produced from the damage and agrees
// with it, so there is nothing for this check to see.
const LESSON_16_AGREEING = [
  ["tsugi-next", "つき", "tsuki"], // meant つぎ (tsugi), "next"
  ["yuki-snow", "ゆさ", "yusa"], // meant ゆき (yuki), "snow"
];

// Real words and phrases with a large や/ゆ/よ after an i-column kana.
const LEGITIMATE = [
  ["biyouin", "びよういん", "biyōin"], // "hair salon" (びょういん, byōin, is "hospital")
  ["omiyage", "おみやげ", "omiyage"], // "souvenir"
  ["iyana", "いやな", "iyana"], // "unpleasant"
  ["kiyuu", "きゆう", "kiyū"], // "needless worry"
  ["nigiyaka", "にぎやか", "nigiyaka"], // "lively"
  // "I have time on Sunday." The pair is ちよ inside にちようび (nichiyōbi, "Sunday").
  ["nichiyoubi-jikan", "にちようびはじかんがあります", "nichiyōbi wa jikan ga arimasu"],
  // "There is a fireworks festival in Yokohama on Sunday." によ straddles に and よこはま.
  [
    "yokohama",
    "にちようびによこはまではなびたいかいがあります",
    "nichiyōbi ni Yokohama de hanabi taikai ga arimasu",
  ],
  ["piyano-kana", "ピヤノ", "piyano"], // an old spelling of "piano", in katakana
];

const asCards = (rows) =>
  rows.map(([id, target, pronunciation]) => card(id, { target, pronunciation }));

function run(root) {
  const result = audit({ outputRoot: root, checks: ALL_CHECKS, only: [ID] });
  return { ...result, findings: result.results.flatMap((r) => r.findings) };
}

test("small kana: all eight damaged Lesson 16 cards are flagged, and block until judged", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    writeUnit(root, "epubs/book/chapter-16", { items: asCards(LESSON_16_DAMAGED) });
    const { findings, results, exitCode } = run(root);
    const flaggedCards = new Set(findings.map((f) => f.key.split("::")[0]));
    assert.deepEqual(
      [...flaggedCards].sort(),
      LESSON_16_DAMAGED.map(([id]) => `chapter-16/${id}`).sort(),
    );
    assert.equal(results[0].tier, "ACK");
    assert.equal(exitCode, 1, "an unreviewed ACK finding blocks");

    const shokuji = findings.find((f) => f.key === "chapter-16/shokuji-shimasu::しよ");
    assert.match(shokuji.message, /writes しよ, and its romaji "shokuji o shimasu" has no "shiyo"/);
    assert.match(shokuji.message, /\(しょ\)/, "the message shows the repaired kana");

    // One sentence, two different losses: ゅ and ょ.
    assert.deepEqual(
      findings
        .filter((f) => f.key.startsWith("chapter-16/ks2-eiga::"))
        .map((f) => f.key)
        .sort(),
      ["chapter-16/ks2-eiga::しゆ", "chapter-16/ks2-eiga::しよ"],
    );
  } finally {
    cleanup();
  }
});

test("small kana: a real word with a large や/ゆ/よ passes", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    writeUnit(root, "epubs/book/chapter-1", { items: asCards(LEGITIMATE) });
    const { findings, exitCode } = run(root);
    assert.deepEqual(findings, []);
    assert.equal(exitCode, 0);
  } finally {
    cleanup();
  }
});

test("small kana: a wrong kana whose romaji agrees with it is out of reach", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    writeUnit(root, "epubs/book/chapter-16", { items: asCards(LESSON_16_AGREEING) });
    assert.deepEqual(run(root).findings, [], "documented as needing a reader, and pinned here");
  } finally {
    cleanup();
  }
});

test("small kana: a non-Japanese unit is not checked", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    writeUnit(root, "epubs/book/chapter-16", {
      meta: { targetLanguage: "ko" },
      items: asCards(LESSON_16_DAMAGED),
    });
    const { findings, results } = run(root);
    assert.deepEqual(findings, []);
    assert.match(results[0].summary, /only Japanese kana is checked/);
  } finally {
    cleanup();
  }
});

test("small kana: an excluded card and a card with no romaji are left alone", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    writeUnit(root, "epubs/book/chapter-16", {
      items: [
        card("cut", { target: "しよくじ", pronunciation: "shokuji", excluded: true }),
        card("unromanized", { target: "しよくじ", pronunciation: "" }),
      ],
    });
    assert.deepEqual(run(root).findings, []);
  } finally {
    cleanup();
  }
});

test("small kana: the target is checked as well as the spoken form", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    // "Let's meet at Yokohama Station at 6:00." The spoken form was written out correctly
    // (あいましょう, aimashō) and the target the learner reads still has the scan's あいましよう.
    writeUnit(root, "epubs/book/chapter-16", {
      items: [
        card("meet-at-six", {
          target: "6じによこはまえきであいましよう",
          ttsText: "ろくじによこはまえきであいましょう",
          pronunciation: "roku-ji ni Yokohama-eki de aimashō",
        }),
      ],
    });
    const { findings } = run(root);
    assert.deepEqual(
      findings.map((f) => f.key),
      ["chapter-16/meet-at-six::しよ"],
    );
    assert.match(findings[0].message, /6じによこはまえきであいましよう/);
  } finally {
    cleanup();
  }
});

test("small kana: pairs are counted, so one real しよ does not cover a damaged one", () => {
  // "After use, have a meal." しよう (shiyō, "use") is a real large よ; しよくじ is the damaged
  // しょくじ (shokuji, "meal"). The romaji spells `shiyo` once and the kana needs it twice.
  assert.deepEqual(
    unspelledLargeKana("しようのあとでしよくじをします", "shiyō no ato de shokuji o shimasu"),
    [{ pair: "しよ", want: "shiyo", repaired: "しょ" }],
  );
  assert.deepEqual(
    unspelledLargeKana("しようのあとでしょくじをします", "shiyō no ato de shokuji o shimasu"),
    [],
  );
  // Katakana is read the same way: キヤンプ for キャンプ (kyanpu, "camping").
  assert.deepEqual(unspelledLargeKana("キヤンプ", "kyanpu"), [
    { pair: "キヤ", want: "kiya", repaired: "キャ" },
  ]);
});

test("small kana: an accepted instance stops blocking, and is keyed to its own pair", () => {
  const { root, cleanup } = makeOutputRoot();
  try {
    writeUnit(root, "epubs/book/chapter-16", {
      items: asCards([["ks2-eiga", "しゆうまつにいっしよに", "shūmatsu ni issho ni"]]),
    });
    writeRaw(
      root,
      join("epubs/book", ACCEPTED_FILENAME),
      JSON.stringify({
        version: 1,
        accepted: { [ID]: { "chapter-16/ks2-eiga::しゆ": { at: "2026-12-20T00:00:00.000Z" } } },
      }),
    );
    const { results, exitCode } = run(root);
    assert.deepEqual(
      results[0].unreviewed.map((f) => f.key),
      ["chapter-16/ks2-eiga::しよ"],
      "accepting しゆ on a card does not accept しよ on it",
    );
    assert.equal(exitCode, 1);
  } finally {
    cleanup();
  }
});
