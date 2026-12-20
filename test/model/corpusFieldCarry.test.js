import test from "node:test";
import assert from "node:assert/strict";
import { corpusItemFields, itemPropertySchemas, validateCorpus } from "../../src/model/index.js";
import { translateCorpus } from "../../src/translate/index.js";

/**
 * Every field a corpus item can carry, and what happens to it when the item becomes a card.
 *
 * `translateCorpus` builds each card from a hand-written list of fields (the assemble functions plus
 * the carry loop near the end of src/translate/index.js), so a field stamped on corpus items and
 * left off that list is dropped in silence. Nothing fails when that happens: the build finishes, the
 * card validates, and the field is simply not there. It took a reader to notice each time
 * (`sourceOrder` sorted the review table wrongly for two chapters; `fillInBlank` cost a unit its
 * drill badges), and each was fixed with a test for that one field.
 *
 * This table replaces the one-field tests with a decision per field. A new corpus field fails the
 * first test until somebody writes down here whether it travels, and the remaining tests hold each
 * declaration to what the code really does.
 *
 * It records what the code does TODAY. A `corpusOnly` reason that starts with "undecided" marks a
 * field whose drop has not been ruled on, and is not an endorsement of dropping it.
 */

// The value is put on a corpus item and must arrive on the card unchanged.
const carried = (sample, extra = {}) => ({ carried: true, sample, ...extra });
// The value is put on a corpus item and the card must not have the field.
const corpusOnly = (reason, sample) => ({ carried: false, reason, sample });

const FIELD_CARRY = {
  id: carried("meal"),
  english: carried("Meal"),
  category: carried("Food"),
  // Only when the corpus already holds a target. A null target is the one translate fills in from
  // the model, so there is nothing to carry.
  target: carried("しょくじ", { needsExistingTarget: true }),
  // The spoken form belongs to an existing target, and the two assemble functions for a null target
  // do not copy it. A null target with a spoken form does not occur.
  ttsText: carried("しょくじ", { needsExistingTarget: true }),
  hint: carried("the event, not the food"),
  scene: carried("asking a colleague about lunch"),
  note: carried("Often with を します."),
  reviewNote: carried("Flagged because the book prints it twice."),
  uncertain: carried(true),
  aiSuggested: carried(true),
  // Zero is a real offset (the first word of the chapter), which is why the sample is zero: a carry
  // written as `if (src.sourceOrder)` would lose it.
  sourceOrder: carried(0),
  // The pre-rename name of `note`. Its value lands on the card as `note` when the item has no `note`
  // of its own; the old name itself is not written.
  cardNote: carried("Older spelling of the back note.", { cardField: "note", without: ["note"] }),

  fillInBlank: corpusOnly(
    "undecided, see report: phase 2's miner stamps it and no card receives it. The card-side " +
      "readers are the drill badge in src/deck/cardFacePreview.js, the place-name check and the " +
      "eval fixtures, and prepare deletes every fillInBlank card of a unit that still mines its own " +
      "drills, so carrying it needs a ruling first",
    true,
  ),
  alternateOf: corpusOnly(
    "undecided, see report: the union reconciler stamps it and both schemas declare it, but no " +
      "card receives it and nothing reads it on either side",
    "れい",
  ),
  repeatOf: corpusOnly(
    "undecided, see report: the collision audit reads it from cards.json, where a reviewer writes " +
      "it by hand, so a card rebuilt from the corpus loses the recorded decision",
    "meal-earlier",
  ),
  // An excluded item is filtered out before any card is built, so these three have no card to land
  // on. The dashboard mirrors an exclusion made on a card back into the corpus; that is a separate
  // path and is not translate's.
  excluded: corpusOnly("an excluded item never becomes a card", true),
  excludedBy: corpusOnly("an excluded item never becomes a card", "human"),
  excludedReason: corpusOnly(
    "an excluded item never becomes a card",
    "duplicate of an earlier card",
  ),
};

const EXCLUSION_FIELDS = ["excluded", "excludedBy", "excludedReason"];

/** A corpus item carrying every field the table declares, apart from the ones named. */
function itemWithEveryField({ existingTarget, without = [] }) {
  const item = {};
  for (const [field, declaration] of Object.entries(FIELD_CARRY)) {
    if (without.includes(field)) continue;
    item[field] = declaration.sample;
  }
  if (!existingTarget) {
    item.target = null;
    delete item.ttsText;
  }
  return item;
}

/**
 * A model stub that answers every translate prompt for the one item under test. Each prompt reads a
 * different subset of the keys (target, pronunciation), so one answer serves all of them and no call
 * leaves the process.
 */
const stubModel = () =>
  JSON.stringify([{ id: FIELD_CARRY.id.sample, target: "ごはん", pronunciation: "gohan" }]);

const workingLibrary = () => ({ load: async () => ({ romanize: async () => "shokuji" }) });
const brokenLibrary = () => ({
  load: async () => {
    throw new Error("dictionary missing");
  },
});

// Every route an item can take through translateCorpus. Each one builds the card with a different
// assemble function, and they all meet in the carry loop.
const ROUTES = [
  { name: "model translates and romanizes", existingTarget: false, library: () => undefined },
  { name: "model romanizes an existing target", existingTarget: true, library: () => undefined },
  { name: "library romanizes a model translation", existingTarget: false, library: workingLibrary },
  { name: "library romanizes an existing target", existingTarget: true, library: workingLibrary },
  { name: "library fails, model romanizes instead", existingTarget: true, library: brokenLibrary },
];

async function cardFor(item, route) {
  const corpus = { meta: { targetLanguage: "ja", sourceType: "epub" }, items: [item] };
  // The fixture has to be a corpus the pipeline would accept, or the test proves nothing about one.
  validateCorpus(corpus);
  const { cards, errors } = await translateCorpus(corpus, {
    runClaude: stubModel,
    getRomanizationLibrary: route.library,
  });
  assert.deepEqual(errors, [], `${route.name}: the stubbed translation should not error`);
  return cards.items;
}

test("every corpus item field has a declaration, and no declaration is stale", () => {
  const declared = Object.keys(FIELD_CARRY).sort();
  const inSchema = corpusItemFields().sort();
  const undeclared = inSchema.filter((field) => !declared.includes(field));
  const stale = declared.filter((field) => !inSchema.includes(field));
  assert.deepEqual(
    undeclared,
    [],
    `the corpus schema declares ${undeclared.join(", ")} and FIELD_CARRY in this file does not say ` +
      `whether translate carries it onto the card. Add it as carried(...) and to the carry in ` +
      `src/translate/index.js, or as corpusOnly("why it stays behind", sample).`,
  );
  assert.deepEqual(stale, [], `FIELD_CARRY names fields the corpus schema no longer has`);
});

test("a field declared carried is one the cards schema declares", () => {
  const cardFields = Object.keys(itemPropertySchemas("cards"));
  for (const [field, declaration] of Object.entries(FIELD_CARRY)) {
    if (!declaration.carried) continue;
    const cardField = declaration.cardField ?? field;
    assert.ok(
      cardFields.includes(cardField),
      `${field} is declared carried as "${cardField}", which the cards schema does not declare, so ` +
        `the card would be refused at the write`,
    );
  }
});

for (const route of ROUTES) {
  test(`carry, ${route.name}: declared fields arrive and corpus-only fields do not`, async () => {
    const item = itemWithEveryField({
      existingTarget: route.existingTarget,
      // An excluded item produces no card at all, which the last test covers. `cardNote` is the
      // fallback for a missing `note`, so it is driven separately below.
      without: [...EXCLUSION_FIELDS, "cardNote"],
    });
    const [card] = await cardFor(item, route);
    assert.ok(card, "the item became a card");

    for (const [field, declaration] of Object.entries(FIELD_CARRY)) {
      if (!(field in item)) continue;
      if (declaration.carried && (route.existingTarget || !declaration.needsExistingTarget)) {
        assert.deepEqual(
          card[field],
          declaration.sample,
          `${field} is declared carried and the card does not have it: add it to the carry in ` +
            `src/translate/index.js`,
        );
      } else if (!declaration.carried) {
        assert.equal(
          field in card,
          false,
          `${field} is declared corpus-only (${declaration.reason}) and the card has it: if that ` +
            `is now intended, change its declaration in this file to carried(...)`,
        );
      }
    }
  });

  test(`carry, ${route.name}: a renamed field lands under its card name`, async () => {
    for (const [field, declaration] of Object.entries(FIELD_CARRY)) {
      if (!declaration.cardField) continue;
      const item = itemWithEveryField({
        existingTarget: route.existingTarget,
        without: [...EXCLUSION_FIELDS, ...declaration.without],
      });
      const [card] = await cardFor(item, route);
      assert.deepEqual(card[declaration.cardField], declaration.sample);
      assert.equal(field in card, false, `${field} itself is not written on the card`);
    }
  });
}

test("an excluded item produces no card, so its exclusion fields have nowhere to land", async () => {
  for (const route of ROUTES) {
    const item = itemWithEveryField({
      existingTarget: route.existingTarget,
      without: ["cardNote"],
    });
    for (const field of EXCLUSION_FIELDS) {
      assert.ok(field in item, `the fixture carries ${field}`);
      assert.equal(FIELD_CARRY[field].carried, false);
    }
    assert.deepEqual(await cardFor(item, route), []);
  }
});
