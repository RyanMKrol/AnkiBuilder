# Retrofitting notes into a deck that is already finished

**Pathway 2 of `build-anki-deck`.** Pathways 1 and 3 take a source and produce units. This one takes
notes about material the deck has ALREADY covered and threads them into units that exist, which is a
different job with different failure modes.

It happens whenever a class runs ahead of, or alongside, a book: the notes cover Lesson 6 grammar and
Lesson 3 counters, and both of those lessons were signed off months ago.

**Every card rule still lives in [card-authoring-rules.md](card-authoring-rules.md) and
[`docs/card-rules-shared.md`](../../../../docs/card-rules-shared.md). Read both before writing a
card:** this pathway authors by hand, so nothing injects the shared rules for you. This file does not
restate any of them. What it covers is routing, and the traps, because those have no home anywhere
else.

**None of the three phases runs on this pathway.** Phases 1 and 2 read a chapter; a retrofit's source
is a handout, a dictated list or another deck, and its destination is a unit that has already been
signed off. What it shares with the other pathways is the audio stage and the deliver, and its gates
are the per-card additions pair rather than a unit's own.

## The shape of the work

1. Read the deck to learn what each unit teaches.
2. Route each incoming item to a destination unit, by judgement.
3. Sweep for duplicates the deck already ships.
4. Merge, stamping every card with the batch.
5. Hand over the **additions review**, not the corpus gate.
6. Audio for the approved cards, then cross-check.

Steps 2 and 3 are the work. The rest is mechanical.

## 1. Learn what each unit teaches, before routing anything

Read the full English gloss list of every base unit, not the chapter titles. The titles will tell you
Lesson 7 is "Going Places (2)"; they will not tell you the book asks by-what-means as `なんで`, never
`どうやって`, which is what actually decides where a `どうやって` card can go. Routing without this is
guessing with extra steps.

Read them in BOOK order, which is `meta.chapterNumber` (the spine index), not folder order. The two
differ: Busy People's `chapter-25` was built late but sits at spine 40, between Lessons 17 and 18. The
listing below sorts by spine for that reason.

```sh
node -e 'const fs=require("fs"),p=require("path");const b="output/epubs/<slug>";
const us=fs.readdirSync(b).filter(d=>!d.includes("-extras")&&fs.existsSync(p.join(b,d,"cards.json")))
.map(d=>[d,JSON.parse(fs.readFileSync(p.join(b,d,"cards.json")))]).sort((x,y)=>x[1].meta.chapterNumber-y[1].meta.chapterNumber);
for(const[d,c]of us){console.log("##",d,"spine",c.meta.chapterNumber,c.meta.chapterLabel);
console.log("  "+c.items.filter(i=>!i.excluded).map(i=>i.english).join(" · "));}'
```

## 2. Route by judgement, with one mechanical rule on top

The rule is the extras pass's own: **a card may use only vocabulary and grammar from its destination
chapter or an earlier one**. Where topical fit and prerequisite disagree, **prerequisite wins**. That
is why `しゅっしんはどこですか` belongs at Lesson 5 rather than with the other introductions: Lesson 1
teaches only the polite `どちら`.

**Do not route by counting new words.** That heuristic was tried and it produced nonsense, because a
card introducing ONE new word inside a frame the deck already teaches is the normal shape of an extras
card, not a problem to be solved. Counting flagged 60 cards as unplaceable when the true number was
zero.

Bare vocabulary has no prerequisite at all, so it can go anywhere and the only question is topical
fit. Use the card's own `category` as the signal, and check it by hand.

Where a chapter has no `-extras` sibling to receive cards, say so and pick a neighbour rather than
inventing a unit.

**Then check every word of every routed card against what the book has taught by the destination.**
"Taught" means taught by the destination unit's place in the book (its `meta.chapterNumber`), the same
order the build scripts use, never by folder number and never by when the class covered it. For each
word the book has not taught by then, do one of two things:

- gloss it in the card's note (the default for a word the sentence needs), or
- route the card to the lesson whose vocabulary list teaches that word, if the card fits there.

A class handout is not prior teaching. 13 of the 26 untaught-word findings in the October 2026 QA
pass came through this pathway, because it had no such step.

**The book wins over the class.** A retrofitted card follows the book's conventions, not the
handout's: the book's spelling and kana choice, its politeness level, its romaji style, and its way
of asking a thing. Where the class and the book disagree on any of these, write the card the book's
way.
The additions gates check English, target, pronunciation and audio, not conventions, so this check is
yours to make before the batch is handed over.

## 3. The duplicate sweep, which has three traps in it

**Compare on the target, and filter `excluded` on BOTH sides.** A card matching one the deck's own
reviewer excluded is not a duplicate: the deck ships neither. Not filtering overcounted by two on a
set of 236.

**Exact matching is not enough.** Normalize away `、。？！` and a leading honorific `お`/`ご` and compare
again. `じゃあまた` is the deck's own `じゃ、また` spelled differently, and exact matching missed it
entirely.

**Read the near-matches, do not act on them.** That same normalization reports `ごふん` as a duplicate
of the counter `ふん`, because it strips a `ご` that is the number five. Roughly a third of what any
duplicate sweep reports is two senses of one word rather than a duplicate.

**Record which card each duplicate duplicates, by id.** Not by string equality: two cards can be the
same expression and different strings, and a retirement step that checks "is the twin still shipping?"
by comparing targets will refuse for a reason that is not true.

## 4. Merging: four things that will bite

**Keep the card id.** The id becomes the `abid:` tag `deliver-to-anki.mjs` matches notes by, so
keeping it is the entire mechanism by which a relocated card keeps its Anki review history instead of
arriving as new with fresh scheduling. Before anything moves, check no incoming id collides with one
the destination collection already ships.

**Strip `fillInBlank`.** It means "the drill miner produced this card for THIS unit", which stops
being true the moment the card moves. `prepare` DELETES a flagged card it does not recognise as its
own, printing a line it is easy to scroll past, and the semantic de-dup only ever considers flagged
cards. The first of those silently deleted a card with real review history.

**Build `corpus.meta` explicitly, never by copying `cards.meta`.** The corpus schema is
`additionalProperties: false` and a cards-only field invalidates the file.

**Stamp a card that arrives WITH a clip as `additionAudioInherited: true`.** A batch that absorbs
another deck brings audio with it; a batch built from a PDF does not. The audio gate separates the
two, because a carried-over clip has already been heard in the deck it came from and a synthesized
one has been heard by nobody, and only the second needs auditioning with care. Record it as you copy
the clip: reconstructing it later is unreliable, because the audio stage renames a cached clip when
it re-resolves it, so "the filename changed" marks cards nobody generated
(the Nihongo absorption had to reconstruct it from the routing table instead).

**Stamp every card with `addition: "<batch-id>"` as you append it.** That is what holds it out of the
deck until it is reviewed, and it is never cleared afterwards, so which retrofit a card arrived in
stays answerable for the life of the deck.

The Nihongo absorption is a worked example of all of this. Its script has been removed from
`scripts/`, and git still has it: `git show c3f200d:scripts/absorb-nihongo.mjs`.

## 5. Hand over the ADDITIONS review

Not the destination units' own gates. The whole point is that they keep their sign-off:
`/additions/<type>/<id>` shows the batch's cards grouped by destination deck, and nothing else.

It has the SAME two gates a lesson has, per card rather than per unit: **Approve** signs off the
content, then audio is generated, then **Mark ready** signs off the clip. A card ships only with
both. That ordering is not ceremony: the content gate is what stops TTS credits being spent on a
card that might be cut, and the audio gate is what stops a silent or mis-generated clip reaching a
deck unheard.

**Never clear `done` on a destination unit to get cards reviewed.** That was the only way before the
gate existed, and it puts hundreds of approved cards back in front of a reviewer to approve a dozen
new ones.

The dashboard's home page lists pending batches, so the work is findable.

## 6. Audio, then cross-check

A content-approved addition has no clip, and it CANNOT ship without one: `assertEveryCardHasAudio`
refuses a build or a deliver holding a silent shipping card, and preflight's `audio-files` check
catches the sneakier case where a clip is named but missing from disk. The one exception is a card
that is silent BY DESIGN, a reading deck's single kanji: it never gets a clip, so the audio gate
accepts it with none and the page does not count it as waiting for one (`markAdditionDone`, with a
test in `test/server/additions.test.js`). Before 2026-10-19 that card could never be marked ready.

The destination unit is still `reviewed: true`, so `anki-builder audio --run <unit>` works untouched
and regenerates only cards whose clip is missing or stale, costing exactly the new cards. Moved cards
bring their existing clips and need nothing, but they still pass the audio gate: a clip that was
right in its old deck is worth hearing once in its new context.

Then **cross-check, because every failure in this kind of work is silent.** A card the drill miner
deleted, a routing row that drifted from the card file, a duplicate whose twin had gone missing, a
unit whose model pass died on a usage limit: each looked exactly like success from the outside, and
each was found by hand. Write a pass that re-derives every claim and exits non-zero when one stops
holding. `scripts/absorption-crosscheck.mjs` is the shape to copy.

## Deliver

Unchanged, with two additions specific to this work. First, if cards are moving between
COLLECTIONS, their Anki notes have to be moved into the destination deck tree BEFORE delivering, or
the deliver cannot see them and adds them fresh with no review history. That is a migration, not a
flag, and [deliver.md](deliver.md) describes its shape.

Second, **commit the destination unit's `cards.json` and `corpus.json` yourself once the audio gate
is signed off, before you point the owner at Deliver to Anki.** The dashboard's Deliver commits only
files the dashboard alone changed (`src/server/dashboardGit.js`). An additions batch never fits that:
the batch was appended from outside the dashboard, and `anki-builder audio` wrote the clip fields
from the CLI. So the button refuses with "edited by the dashboard AND by something else" and
delivers nothing. By then the owner's approvals and Mark ready clicks are the last edits in the
file, so committing it whole is safe. On 2026-11-04 the owner hit that refusal because the handover
said the button would commit everything.

## Retrofitting a v1 lesson to the v2 split

The same machinery re-shapes a lesson built before the base/extras split (Lessons 0 to 16 of Busy
People). Lessons 15 and 16 were done this way on 2026-09-28, at the owner's request, because neither
had been studied yet. The order that worked:

1. **Shadow-run v2 on the lesson** (`node scripts/shadow-run.mjs chapter-N --extras --keep`). It
   writes nowhere near the deck, and reading its base and extras output against the lesson is what
   tells you whether anything is actually missing. For both lessons it found almost no missing
   vocabulary and would have made the lesson bigger, so treat it as evidence, not as the answer.
2. **Judge every card against the book**, then show the owner a proposal before touching anything.
3. **Check Anki before cutting a delivered card.** Read each candidate's `reps`, `lapses` and `type`
   over AnkiConnect. A card with review history is not cut: deleting its note takes the history
   with it, and "it duplicates another card" is not worth that. The Lesson 15 retrofit cut a Nihongo
   card with intervals of 23 and 51 days and had to restore it before the cleanup.
4. **Apply on disk:** cut with `excluded` and a written reason; move cards between the base and
   extras units with their ids, clips and `additionAudioInherited: true`; stamp moved and new cards
   with the `addition` batch; refresh the base's dedup-library entry (the same projection Mark
   reviewed writes). Neither unit loses its sign-off.
5. **Additions review, audio, additions audio gate, deliver**, as above.
6. **Then finish in Anki what delivery never does.** Delivery leaves moved notes in their old deck
   and reports cut ones as orphans. Back up the deck with scheduling (fail-closed), `changeDeck` each
   moved note after snapshotting its scheduling and abort if anything differs afterwards, and delete
   only cut notes none of whose cards has ever been reviewed, checked again immediately before the
   delete. A second deliver should then report nothing updated, added or orphaned.

A retrofitted lesson is still not phase-built, so preflight's `base unit sentences` check keeps
listing it among the exempt legacy units. The split was judged by hand at step 2; do not stamp
`meta.phase` to get it checked, because that field says how the unit was built.
