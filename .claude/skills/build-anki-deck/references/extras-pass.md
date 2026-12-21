# Step 3b: The extras pass — build the lesson's drill unit (EVERY chapter, always)

This is the reference for the extras unit described in [SKILL.md](../SKILL.md) Step 3b. On a book
chapter the unit is built by `node scripts/build-extras.mjs` (phase 2), not by hand. Load this file
before you review that unit at gate 2: it says what the unit is for, what its cards must not break,
and how to read the audits. A section that covers hand-authoring says so at its top.

**Run this for every chapter of a book (and every lesson of a course), once the base unit is marked
reviewed (gate 1).** The audits below diff the new cards against the base unit's card set, and an
exclusion made at gate 1 changes that set, so extras authored while the base is still in review are
audited against a card set that no longer exists. The base does not need to be done: audio comes
after both content gates, and the two units share that last review. A textbook chapter always teaches far more than the
extraction turns into cards. Two things get lost every time:
the chapter's own spoken material (Target Dialogue, Speaking Practice, Short Dialogues), which the
extraction skips while mining the vocabulary tables dry; and any sense of *coverage*, so a lesson ends
up with forty bare nouns that appear in no sentence, a particle taught with one example, and a
conjugation chart that is carded half-way. The result reads complete and drills badly.

The extras pass fixes both. It is not optional polish, and it is not a one-off migration: treat it as
a standard step of building any chapter.

## Why it is a SEPARATE unit, not more cards in the lesson

The additions roughly double a lesson. Folding them into the base lesson makes the first encounter
with a new chapter enormous, which is exactly how a learner burns out on a deck. So the drills ship as
their own unit, a SIBLING of the lesson under a shared grouping deck:

```
Japanese for Busy People Book 1: Kana
├── Frequently Used Expressions                          ← ungrouped label: stays one level up
└── Lesson 5                                             ← grouping deck, HOLDS NO CARDS
    ├── Shopping (2): Two Bottles of That Wine, Please           ← the base lesson, unchanged size
    └── Shopping (2): Two Bottles of That Wine, Please (Extras)  ← the drill unit
```

This gives all three study modes: the lesson alone, the drills alone, or both together by clicking
the group. Anki gives every deck its own new-cards-per-day limit, so a learner can meet a chapter at
a comfortable pace and turn its drills up (or off) on their own.

**⚠️ THE RULE: a deck that HOLDS CARDS must never have children.** Anki studies a parent deck
together with every deck beneath it, so a card-holding parent can never be studied on its own. This
was first built with the drills nested under the LESSON deck (`Book::Lesson 5::Extras`), which made
Lesson 5 unstudyable without its drills — the exact opposite of why they were split out. It looked
tidier and was completely wrong, and it had to be undone after the cards were in a live collection.
Grouping decks are fine *because they hold nothing*.

`src/deck/deckPath.js` owns this: `unitDeckSegments(label)` splits a `"Lesson N: Title"` label into
`["Lesson N", "Title"]`, and a label with no such prefix stays one level up. It is called by BOTH the
`.apkg` builder and the AnkiConnect deliverer — deriving the deck name in two places is what once
delivered a unit into a differently-named deck than the package created. Any new unit type goes
through that one function too.

**The grouping depends on the label, so give a unit a `"Lesson N: Title"` label.** An EPUB's own
table of contents already does this (`"Lesson 5: Shopping (2): …"`). A **course** built from dictated
words does NOT: `--lesson-label` defaults to a bare `"Lesson 5"`, which has no title to group with, so
the lesson and its extras end up as two flat siblings instead of nesting. If a course is going to get
extras units, pass a real title — `--lesson-label "Lesson 5: Ordering Food"` — when you assemble it.
On disk a course's drill unit is `lesson-<n>-extras/`, exactly mirroring `chapter-<n>-extras/`.

**On disk** the drill unit is a sibling folder of its lesson, suffixed `-extras`:

```
output/epubs/<book-slug>/
  chapter-5/          cards.json, audio/, …     ← base lesson
  chapter-5-extras/   cards.json, audio/, …     ← its drills
```

Its `cards.meta` carries:

- `chapterNumber` — **the same number as the base lesson**, so it sorts immediately after it everywhere.
- `chapterLabel` — `"<base label> (Extras)"`. This is both the dashboard's display name and what the
  Anki deck path is derived from, so the `" (Extras)"` suffix is what keeps the two decks distinct.
  Because the base label already starts `"Lesson N: "`, the suffixed label groups under the SAME
  `"Lesson N"` deck as its lesson, which is the whole mechanism — see `unitDeckSegments` above.
- `baseChapterLabel` — the base lesson's label, recorded so the pairing is discoverable. It does not
  affect the deck name; see the warning above about never nesting.
- **NO `epubHash`.** The dedup library is keyed by `(epubHash, chapterNumber)`, so an extras unit
  carrying one would overwrite its base lesson's entry the moment it is marked reviewed, corrupting
  every later chapter's backward-dedup.

**Do NOT build `corpus.meta` by copying `cards.meta`.** They are different schemas, and the corpus one
is `additionalProperties: false`, so `baseChapterLabel` (a cards-only field) makes `corpus.json`
invalid the moment it is copied across. Every extras unit built before this was written carried it,
because copying the whole meta object is the obvious thing to do and nothing ever complained: the
corpus schema is only enforced on the `assemble` path, which a hand-authored unit never takes. Build
`corpus.meta` explicitly from the fields the corpus schema declares, and likewise keep card fields
that only exist on the cards side (`ttsText`, `pronunciation`, `audio*`, `aiSuggested`) out of corpus
items.

**Give every field the type the schema declares, and NEVER a `null` placeholder.** Only `note`,
`cardNote`, `reviewNote`, `hint` and `scene` accept `null`. Everything else is a plain `string`, which
means an absent value must be an ABSENT KEY — `"ttsText": null` fails validation. A hand-authored unit
is the one place this bites, because it skips the translate stage that would otherwise shape the
fields, and the failure surfaces late and unhelpfully: the dashboard refuses the review click with
`invalid card data after edit: Property reading in items[0] must be of type string`, naming one field
of one item, so fixing it one message at a time is a trap. Check the whole unit at once:

```sh
npm run validate:decks        # every corpus.json/cards.json under output/, against src/model
```

Run that before handing over the review link, not after the reviewer hits a wall. It is not part of
`npm run ci` because the audio and caches it also reads are gitignored, so CI has no real deck data to
check.

Everything else works unchanged: the dashboard lists it as its own reviewable unit, it has its own
content gate (gate 2), it shares the chapter's audio gate with the base, and `deck --book-dir` merges
it only once it is `done`.

## What the unit has to cover

**You do not author this by hand on a book chapter.** `node scripts/build-extras.mjs` does both
halves below: its three miners do the first, and its gap author and inventive author do the second.
This section is what you judge their output against at gate 2.

**What the book prints and the deck missed.** The sentences and questions the book itself contains
that never became a card, in the book's wording. The Target Dialogue and Speaking Practice sections
are where the misses concentrate: check them first, every time. Lesson 16's hand-built extras shipped
39 cards from a read that stopped at EXERCISES V of VIII, and the two unread exercises held a
four-turn dialogue and the only use of `みなみぐち` and `しんじゅく` in the whole chapter.
`node scripts/chapter-outline.mjs <baseRunDir>` prints the chapter start to end if you need to check
a unit against it (pass the BASE unit's run dir: an extras unit carries no `epubHash` by design).

**Systematic coverage.** These sentences are constructed, which is expected and sanctioned. Three
jobs, and let the counts decide the size:

1. **Particles.** For every particle the chapter uses, aim for at least three genuinely different
   examples (different slot, different vocabulary, at least one in question form). Where a particle
   contrasts with one already known (は/が, に/で, へ/に, を/が), write a **minimal pair**: two
   sentences differing only in the particle, each with a `note` naming the contrast. These are the
   highest-value cards the pass produces.
2. **Vocabulary.** Every content word in the chapter's vocabulary that appears in no sentence gets
   one, built only from vocabulary already introduced.

   **"The chapter's vocabulary" means every CARD the base unit shipped, not the vocabulary table's
   headwords.** Read narrowly, this rule passes a lesson that is failing it: lesson 15's vocabulary
   table was fully covered — every headword had a card — while twelve of its twenty-one dictionary
   forms and five of its ます-forms were carded bare and used in nothing, on a chapter whose entire
   grammar point is the ます↔dictionary correspondence. A conjugation chart carded as a list is the
   "carded half-way" failure at the top of this file, and the headword check cannot see it.

   Don't count by eye — `preflight` computes it. The **`taught, never used`** check (INFO tier,
   `src/audit/checks/taughtNeverUsed.js`) lists every card in a lesson whose target appears inside no
   other card of that lesson, judging the base unit and its extras together as one product.
   `build-extras` computes the same list over the base unit and hands it to the gap author. Run
   preflight at gate 2 and read what is still on it. Expect some legitimate standalones (an
   exclamation, a greeting, a fixed reply) and dismiss those; the rest are cards the unit is missing.
3. **Forms.** Whatever the chapter teaches (です/じゃありません/ですか, ます/ません/ました/ませんでした,
   〜から〜まで). Supply a contrast set **on fixed vocabulary** so the transformation is visible rather
   than three unrelated sentences.

## First, look at the chapter's IMAGES (nothing records whether extraction did)

This sweep is a **required step of the BUILD** ([SKILL.md](../SKILL.md) Step 2), run while
`assemble` is still working so the finding reaches the reviewer with the gate-1 link. It is repeated
here because this is the pass that acts on it: if you arrive at an extras unit and no image sweep was
reported for the chapter, do it now, before you review the unit.

**Find the chapter's images and LOOK at anything that isn't decoration.** The extraction pass is
given them (the images are written beside the cached chapter file, and its prompt tells it to open
each one), but nothing records what it opened or what it concluded — so a table it skipped and a
chapter that had no table produce identical output. Every stage after it (the drill miner, the note
pass) genuinely does read text only. Either way the failure looks the same: not a gap, but a chapter
that appears never to have taught the material. Publishers do this constantly for grid-shaped
content, which is exactly the content that carries a grammar paradigm.

```sh
node scripts/chapter-images.mjs <runDir>     # or: <epubHash> <chapterNumber>
```

The images are already on disk in the book's cache, written next to the cached chapter file when the
chapter was extracted — there is nothing to unzip. The script prints each one's path and quotes the
book's `conventions.md` where it names the file.

On a phase-built chapter, `build-extras` does part of this for you: its `figures` step hands the
three miners every transcription phase 1's image specialist wrote into the base unit's
`image-verdicts.json`, so a drill cued by pictures (a circled picture beside a crossed-out one) is
answerable. If its notes say `figures: skipped`, the base unit had no verdicts file and the miners
read the pictures blind, so check every picture-cued drill yourself.

Then **read the files that matter** (the Read tool renders images) and check the unit against what
they teach. Two cheap signals that an image is load-bearing rather than decorative: it sits
directly under an exercise or grammar heading whose text then runs out (a heading followed by nothing
is the giveaway), and it is referenced by prose that has no visible referent. Judge by position, not
by filename.

## Audit a paradigm across the WHOLE deck, cell by cell

When a chapter teaches a **paradigm** (a form that varies over a closed set of slots: present/past ×
affirmative/negative, plain/polite, a counter series, a case or gender table), do not eyeball whether
it "feels covered". Enumerate the grid, then check every cell against **every card in the book**, not
just this chapter's, because earlier lessons often fill part of it and later gaps are invisible from
inside one unit.

You author the grid; the matching is a script:

```sh
node scripts/paradigm-grid.mjs <bookDir> --grid <spec.json> [--hits]
```

The spec is a small JSON file you write for the chapter, because knowing WHICH paradigm it teaches is
judgement:

```json
{
  "name": "あります / います",
  "cells": [
    { "label": "inanimate affirmative", "form": "あります" },
    { "label": "inanimate negative", "form": "ありません" },
    { "label": "animate affirmative", "form": "います", "notForms": ["ちがいます"] }
  ]
}
```

It reads every unit's `cards.json` (extras included), applies the two matching rules below, and prints
each cell with its hit count; `--hits` prints the matching cards themselves.

**Do not trust a bare substring match, and sanity-check the hits before you report them.** For an
adjective table it is usually safe, because `おおきくないです` appears in nothing else. For a verb
paradigm it is badly wrong: `いました` matches inside `かいました`, `ちがいます` contains `が` + `います`,
and `ありません` sits inside the copula's `じゃありません`, so a naive audit of あります/います reports
almost full coverage of a paradigm the deck barely touches. The script does two of these for you: it
requires the form in **predicate position** (preceded by a particle such as が, は, も, に, or the
start of the string) and excludes the paradigm's own longer forms automatically, derived from the
grid's other cells. What it cannot do is tell a real particle from the same kana inside a word
(`ちがいます` is ち + が + います to any string matcher), which is what a cell's `notForms` is for:
record a confusable once and nobody rediscovers it. So **read the matching cards** (`--hits`) before
believing the result. If a cell's only hit is a word you did not expect, it is a false positive: add
it to that cell's `notForms` and re-run.

Report the result as a grid with the review link, and let the misses decide what the unit still
needs. Expect real holes: the passes that built earlier lessons never saw the paradigm as a paradigm,
so coverage tends to be lumpy (every cell for one or two words, one cell for the rest).

**Deliver the missing cells as sentences, never as table rows.** A paradigm table with a dozen entries
is a recitation list, and carding it directly produces exactly the padding this pass exists to avoid:
the learner memorises the table's rhythm instead of the transformation. Use **fixed frames**, one
sentence per cell with only the inflection changing, so the transformation is the sole variable; give
the irregular members a `note` naming what the regular pattern would predict and why it breaks; and
spend a card on any member that looks like it belongs to another class (a な-adjective that ends in
い, a noun that takes an unexpected counter), since that is where a learner silently goes wrong.

## Rules the pass must not break

Everything in [card-authoring-rules.md](card-authoring-rules.md) still applies (kana-only for a kana
deck, sentence-case English, no editorial spaces, no terminal `。`, a `ttsText` for any numeral, a scene
or hint on every collision, split Q&A, an answer card that is answerable alone). On top of those:

- **Only vocabulary and grammar from this chapter or an EARLIER one.** This is the rule most likely
  to be broken and the most damaging when it is.
- **Never use a form the chapter has not reached.** An agent that reaches for past tense in Lesson 4
  because it is natural Japanese has produced a card the learner cannot study.
- **Mark every card `aiSuggested: true`** with a `reviewNote` saying which job it serves and whether
  it was lifted from the book (name the section) or constructed.
- **Do not add bare vocabulary cards, numbers, or counter recitations.** Those are already
  over-drilled. Deliver a missing word inside a sentence.
- **Vary the frame, not just the noun.** Ten sentences on one pattern with interchangeable nouns is
  padding, not practice.

## Finalize the unit: one command, in the order that matters

Once the cards are authored and merged into the unit, the rest of the pass is a fixed sequence with
real ordering constraints, and it is a sequence that has been got wrong in production more than once.
Run it as one command:

```sh
node scripts/finalize-extras.mjs output/epubs/<book-slug>/chapter-<n>-extras
#   --seed <text>   override the re-order seed        --dry   print the plan without running it
```

It runs, in this order, printing every report in full:

1. **`prepare`**: first, because on a hand-authored unit it GROWS the unit (see below). Auditing
   or ordering before it measures a card set that is about to change. ⚠️ It spends model credits. On
   a phase-built unit `build-extras` has already run it, and it adds no cards.
2. **the cross-chapter duplicate check** — report only, never `--apply`.
3. **the deck-wide collision audit** — report only, by design.
4. **`extras-order --apply`** with a fresh seed, so the cards `prepare` just mined fold into the
   shuffle instead of sitting as a predictable block at the end.
5. **`validate-decks`**, then **`preflight`** on the collection, so the last things that run see the
   unit exactly as the reviewer will.

**It applies nothing except the ordering, and it decides nothing.** Which reported duplicate is real,
how to word a missing cue, whether an exclusion should be reversed: all of that is yours, and it
exits 2 to say a report is waiting for you rather than to say something is broken. The sections below
are the reasoning behind each step, and how to judge what it prints — read them, that is what they
are for.

## The gate that catches what the agents cannot

Each agent sees earlier chapters but **not later ones**, so a card added to Lesson 3 can duplicate one
that already exists in Lesson 8. The agents structurally cannot catch this. After merging, always run:

1. **A cross-chapter duplicate check** — run the script, don't re-derive it:

   ```sh
   node scripts/extras-duplicate-check.mjs output/epubs/<book-slug>
   ```

   It groups every card in the whole book by `target` and reports each group that spans more than
   one unit, keeping the EARLIEST occurrence as the keeper.

   **Read the report and decide card by card. Do NOT reach for `--apply`.** The script's grouping is
   correct and its judgement is not: a shared `target` is just as likely to be two genuinely
   different senses of one word as it is a real duplicate. On this book, `に` groups all five of its
   particle senses with the NUMBER 2, and picking the earliest occurrence keeps the number and
   excludes every particle. `さん` keeps the number 3 over the honorific; `ご` keeps the number 5.
   Roughly a third of the groups it reports are cards that should stay.

   `--apply` still exists for the case where you have read the report and every group really is a
   duplicate. It refuses reviewed/done units without `--force`, and refuses a DELIVERED collection
   without `--force-delivered` on top (an exclusion there does not reach Anki: the learner keeps
   drilling the card until somebody suspends it by hand). It is not a step in this procedure.
   Excluding a card that is the only teaching of a sense removes it from the deck with nothing to say
   it is gone. When it does write, it mirrors each exclusion into that unit's `corpus.json` as well,
   the way `extras-order.mjs` mirrors ORDER — otherwise the corpus review keeps offering an item the
   deck will never ship, and the dedup library saved from that corpus keeps counting it as taught.

   **Run this at the end of every chapter, not only during an extras pass.** It is the same rule the
   collision audit follows, and for the same reason: a duplicate is created by a LATER lesson
   re-teaching an earlier one's word, so no single-lesson pass can see it. There is a second, sharper
   reason to catch it early. When two cards share a `target` they very often share a generated `id`
   too, and a card id becomes the Anki note guid, so the book build **refuses to package the deck at
   all** rather than collapse two cards onto one note. That refusal fires at **Mark done**, which is
   the worst moment: the corpus review has already passed, the unit is signed off, and fixing it
   means editing a finished unit. Running the check while the lesson is still at gate 1 turns the
   same problem into one tick of an Exclude box.
   **An excluded duplicate can still block every tool, if it shares a DELIVERED id.** A unit counts
   as delivered when any of its card ids is in the collection's delivery record, and that check
   reads every card, excluded or not. On Lesson 19 the extras miner re-mined
   `ちょっとまってください` under chapter 0's exact id (a card already in the live collection), so
   the whole new unit read as delivered and `extras-order` refused with advice to pass
   `--force-delivered`. Excluding the card did not clear it.

   **Re-identify it; do not reach for the flag.** Give the excluded duplicate its own id (the `-l19`
   suffix convention) and the block clears, because nothing in the unit is in Anki any more. The
   flag would have silenced a correct report about a real duplicate, and the check is right to be
   conservative: its real case is a card delivered and THEN excluded, which still exists in Anki as
   an orphan.

2. **A deck-wide collision audit** — also scripted:

   ```sh
   node scripts/extras-collision-audit.mjs output/epubs/<book-slug>
   ```

   It groups by normalized `english` and by `target` and lists every group with more than one
   distinct answer. The English key ignores case, trailing punctuation, square brackets (the word
   inside is kept, so "May I sit [here]?" and "May I sit here?" are one front) and a leading
   article; round-bracketed cues like "(casual)" or "(male speaker)" are kept, because they are
   what tells two cards apart. Each group's members are flagged when they have no cue **on the
   face they actually collide on**: a `hint` or a `scene` for an English-gloss group, a `scene`
   ONLY for a target group, since a hint renders on the back of a Recognition card (exit 2 when
   any are missing). It is
   report-only: fix the collisions the pass introduced, and report pre-existing ones rather than
   inventing wording for cards the human already signed off.

   Run it at the end of every chapter, not only when an extras unit is in flight: collisions
   accumulate across lessons and no single-lesson pass can see them. Before wording a cue, check the
   two glosses actually differ, since some collisions are duplicates that want excluding instead.
   Both points are in [card-authoring-rules](card-authoring-rules.md).

## Order the unit: shuffle, then hoist its foundations

Run the script rather than hand-rolling it:

```sh
node scripts/extras-order.mjs output/epubs/<book-slug>/chapter-<n>-extras            # preview
node scripts/extras-order.mjs output/epubs/<book-slug>/chapter-<n>-extras --apply    # write
```

It applies both passes below (seeded shuffle, then hoist), keeps `corpus.json` in the same order,
defaults the seed to the unit folder name so re-runs are stable, and refuses a reviewed/done unit
without `--force`. The rationale, so you can sanity-check its output:

An extras unit must NOT ship in the order it was built. The cards come out grouped by how they were
made — each Q&A pair adjacent, each contrast set adjacent, one coverage job after another — and that
grouping is a crutch. A learner who has just seen "Is this a key?" can predict that the next card is
"Yes, it's a key" and answers from position rather than knowledge. Run two passes, in this order.

**1. Shuffle the whole unit.** This is safe *only* because of the rule enforced when the cards were
written: every elliptical answer carries a `scene` naming the question it replies to, so no card
depends on its neighbour. If that rule was skipped, fix the scenes before shuffling, not after.
**Seed the shuffle.** An unseeded one re-orders the deck on every re-run, and card order is what a
fresh `.apkg` import turns into new-card position.

**2. Hoist the unit's foundations to the front.** A card is foundational when at least **2 other
cards in the same unit contain its target verbatim**: `おしえてください` sits inside
`〜をおしえてください`, `きません` inside a full negative sentence. Meeting the atom before the
molecules is the same atoms-first principle the pedagogical sort applies at assemble. Order the
hoisted cards **shortest first**, which both puts the most atomic material first and guarantees a
substring is never introduced after a card that contains it.

Two kinds of false positive must be filtered out, or the front of the deck fills with noise:

- **Elliptical answers.** `くじからです` ("It opens at 9:00.") is a substring of several longer
  sentences but teaches nothing alone; it is a reply, not a building block. Identify these by the
  authoring rule above: their `scene` starts with "answering".
- **Fragments ending in a bare particle.** `ささきさんは` is a name plus a topic marker, so it
  prefixes every sentence about that person for a boring grammatical reason. The card is fine; it
  just isn't a foundation.

A unit with no shared atoms legitimately hoists nothing — don't force it.

Keep `corpus.json` in the SAME order as `cards.json`, or the reviews and the deck disagree.

## Run `prepare` on the unit, or the review gate stays shut

**This section is about a hand-authored extras unit (one with no `meta.phase`).** `build-extras.mjs`
chains into `prepare` itself, and on a phase-built unit `prepare` skips the drill miner and its
de-dup, so nothing below about the unit growing applies there.

Authoring the unit's files is not the last build step. The readiness gate
(`src/cards/readiness.js`) holds every non-template unit out of review until `prepare`'s two pass
markers (`enriched`, `notesEnhanced`) are set, and a hand-authored extras unit has neither. The
dashboard will say "Not ready to review" and hide the Mark reviewed button. `finalize-extras` runs it
FIRST for exactly this reason; on its own it is:

```sh
anki-builder prepare --run output/epubs/<book-slug>/chapter-<n>-extras
```

What it does to an extras unit, concretely: the translate step no-ops (cards.json already exists and
is complete); the fill-in-the-blank miner runs with no chapter file (extras meta has no `epubHash`),
so it composes a handful of drills from the unit's own patterns, and its semantic de-dup usually
excludes most of them as repeats of ground the pass already drilled; the cross-lesson note pass adds
backward references, backing up first. None of your cards are dropped or rewritten (only
`fillInBlank`-marked cards are ever touched by the de-dup). That growth is why the audits and the
ordering run AFTER it, and why the re-order needs a new seed: the surviving mined cards must fold
into the shuffle instead of sitting as a predictable block at the end. `finalize-extras` does that
sequencing; running the steps by hand means doing it in that order yourself.

## Adding cards to an extras unit that is already DONE and delivered

The procedure above builds a unit from nothing. Adding to a finished one is different, and the order
matters, because three separate guards stand between you and a signed-off unit that is live in Anki.

1. **Clear `done` first.** `node scripts/undone-unit.mjs <unit> --force-delivered --no-rebuild`
   backs the file up, clears `meta.done` and (without `--no-rebuild`) rebuilds the package. Use
   `--no-rebuild` when you are touching several units and rebuild once at the end.
2. **Then withdraw the corpus sign-off**, so the added cards actually face gate 1 instead of shipping
   unreviewed. `unmarkCardsReviewed` refuses while `done` is still set, which is why it goes second.
3. **Never un-review a BASE unit to do this.** A base unit's sign-off owns its dedup-library entry,
   and withdrawing it calls `removeChapterCorpus`, which deletes the entry every later chapter's
   backward dedup reads. An extras unit is safe because it carries no `epubHash` and so owns no key.
   If a base unit needs a one-field fix (a `hint` to settle a collision, say), edit the field through
   `mergeIntoCardsFile` and leave the review state alone.
4. **Merge through `mergeIntoCardsFile`**, not a bare write: it re-reads the file, appends only ids
   that are not already there, and writes through `writeUnitJson` (validate, stamped backup, atomic
   write, re-validate what landed). Mirror the same items into `corpus.json` in the SAME order, built
   from the corpus schema's own fields, or `corpus-drift` reports it.
5. **`npm run validate:decks`, then `finalize-extras`,** then both gates as usual.

The Nihongo absorption is a worked example of all of this: a one-off migration that folded a
retired course and two PDFs of class notes into fifteen delivered extras units at once. It has been
removed from `scripts/`; read it from git (`git show c3f200d:scripts/absorb-nihongo.mjs`) if you are about to do something
similar.

**Cross-check the result afterwards, because these failures are silent.**
`scripts/absorption-crosscheck.mjs` is the pass written for the Nihongo absorption, and its shape is
worth copying for any bulk relocation. It re-derives every claim the move makes and exits non-zero
when one stops holding: every routed card present and shipping, no relocated card still carrying
`fillInBlank`, every dropped card's twin still in the deck, no id shipping twice, every clip a card
names actually on disk, `cards.json` and `corpus.json` agreeing on order, no unit left with a failed
model pass, and the source collection unmutated.

Each of those was a real defect in that migration, and every one of them looked exactly like success
from the outside. A card the drill miner deleted, a routing row that had drifted from the card file,
a duplicate whose twin had gone missing, a unit whose model pass died on a usage limit: none of them
raised anything. Checking by hand found them; a script is what makes the checking repeatable.

**A relocated card keeps its card id.** The id becomes the `abid:` tag `deliver-to-anki.mjs` matches
notes by, so keeping it is what lets the live note be found and updated in place, with its scheduling,
instead of added fresh. Changing the text of a moved card is fine and delivers as a field update;
changing its id is what silently orphans it.

## Reviewing and shipping it

The extras unit has no audio when created, so it lands at the **corpus stage**, which is the right
place: Target and Pronunciation are inline-editable there. The reviewer signs it off with **Mark
reviewed** in the dashboard; never set `reviewed` yourself. Then Step 4 generates audio for it
together with its base unit, and **Mark done** on the chapter page folds it into the package as its
own sub-deck beside the lesson.

Build the extras unit for chapter N **before** moving on to chapter N+1, same as the base lessons.

## The base-split check and the noun + particle + verb compound

`preflight`'s `base-split` check flags a base-unit card whose target reads like an utterance, because
a base unit holds lexical entries and sentences belong here. On a language that builds verbs by
attaching a generic "do" verb to a noun, it fires on ordinary vocabulary: `しょくじをします`,
`りょうりをします`, `はなみをします` are single headwords the book lists in a WORD POWER table, and they
have a particle and a predicate because that is how the word is spelled.

**The check says so itself** -- "if it is a fixed expression the book glosses as a single unit, it
belongs exactly where it is and this finding is a false positive" -- so read the chapter's own
vocabulary block before deciding, then `--accept` with a note saying you did. On Lesson 17 that was
seven findings and all seven were false positives.

What a REAL finding looks like: a target with a subject in it, or one the book prints inside a drill
rather than in a vocabulary list.
