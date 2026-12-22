---
name: onboard-epub
description: Prepare a new EPUB for deck building. Survey its structure, work out where this publisher differs from the last one, and draft the book's config for a human to review and commit. Run this once per book, before its first chapter.
---

# Onboard a new EPUB

Run this **once per book, before its first chapter is built**. It produces one artifact: a draft
`hints` block for the book's `book.json`, ready for a human to read and commit.

Nothing here spends money and nothing here writes to the library. Every step is a read. The one
thing that can follow step 0 and does spend money, converting a book of page images, is a separate
procedure the user decides on.

## Why a book needs onboarding at all

Because no two publishers mark anything up the same way, and because the pipeline's own failure mode
is that an absent thing looks exactly like a working one.

`vocabCoverage` decided what a vocabulary table was by matching `class="voca"`. On the one book this
project is proven on, that is right. On any other book it returned an empty list, reported zero
uncovered headwords, and **printed clean**. Nothing was broken, nothing was logged, and the check
that existed to catch missing vocabulary was silently answering a question about a different book.

v2's answer is a split. Facts about a book that code may branch on are `invariants`, and adding one
is a reviewed change to an allow-list in `src/corpus/bookConfig.js`. Everything else this survey
learns is a **hint**: it reaches prompts as orientation and nothing branches on it, so a wrong or
missing hint costs recall, never correctness.

**That is why guessing is worse than leaving a hint unset.** A wrong hint is silent. A missing one
makes the check say *unknown*, which is a state somebody looks at.

## 0. Can the pipeline read this book at all?

```sh
node scripts/remaster-epub.mjs check <path/to/book.epub>
```

Free and read-only. It gives one verdict:

- **`native`**: carry on with step 1.
- **`remaster`**: the book's pages are pictures (a PDF, or a PDF converted to EPUB), so there is no
  text for anything below to read. **Stop onboarding here** and run the
  [`convert-book`](../convert-book/SKILL.md) skill, which is the whole procedure. It spends money,
  about two vision calls per page, so it asks the user before each paid step. Once the
  book has been converted, onboard the EPUB the conversion writes, never the original, and only
  after `node scripts/remaster-epub.mjs verify <original.epub> --book <converted.epub>` passes
  for the whole book. Step 1's probe cannot tell a complete conversion from one missing a lesson.
- **`glyphs`**: the book is text, but hundreds of its words (usually kanji with their reading) are
  printed as pictures inside it, so the pipeline would read each one as a gap. **Stop onboarding
  here** and follow "Words printed as pictures" in the [`convert-book`](../convert-book/SKILL.md)
  skill. It writes a fixed copy of the book; onboard that copy, never the original.
- **`blocked`**: neither path can use the book. The check says why. Report it; do not work around it.

## 1. Will this book work at all?

```sh
node scripts/epub-probe.mjs <path/to/book.epub>
```

Free and read-only. It reports the spine, the navigation document, how each nav entry classifies, the
Anki deck path each label would produce, and a flat list of warnings: label collisions, spine files
the nav never names, chapters that are almost all image and barely any text, and a size well past
anything that has been through here.

**Read the warnings before anything else.** Two of them decide whether onboarding is even the right
next step:

- **A label collision** means `--lesson "<label>"` is ambiguous and two lessons would file into one
  Anki deck. That is a blocker, not a note.
- **No navigation document** means lesson selection falls back to raw spine indices, so this book
  will be built by `--chapter-number` throughout. Worth knowing before the first build rather than
  during it.

## 2. What is this publisher's markup?

```sh
node scripts/epub-hints.mjs <path/to/book.epub>      # or an epubHash already in the library
```

Free and read-only. It samples spine files spread across the book (not the first N, because front
matter is the part least likely to look like a lesson) and prints frequency tables for the four
things a hint is about.

**It counts and it concludes nothing**, on purpose. Which class means vocabulary is a judgement, and
a script making it is how `class="voca"` got hardcoded in the first place.

## 3. Judge the evidence

This is the step that is yours. Four hints, and for each one the question is the same: is there a
signal here, and am I confident enough to write it down?

| Hint | What to look for |
| --- | --- |
| `vocabularyTableClass` | one class on `<table>` far more common than the rest. Open a chapter and confirm those tables really are vocabulary before you write it. |
| `vocabularySubRowClass` | a class inside tables marking rows that CONTINUE the entry above rather than starting a new one. Rarer, and easy to get wrong; leave it unset unless you have looked. |
| `numberedBlockMarkers` | image stems appearing in runs across many chapters, e.g. `enum` and `wnum`. Each entry is `{ filenamePrefix, label }`, and the label is what the block is called in the book's own words. A book that heads its exercises with printed text instead (`EXERCISE 1`, `EXERCISE 2`) takes `{ headingText, label }`: `headingText` is the words before the number, as printed. Without either, the extras phase cannot run its exercise miner and says so in its notes. |
| `lessonLabelWords` | the words this book's lesson labels begin with. Usually two or three, with a long tail of front-matter words to ignore. |

**For `numberedBlockMarkers`, read the printed titles too.** The survey also counts titles printed
in capitals, and the ones followed by a number (`printed titles followed by a number`). A word that
appears there across many chapters, such as `EXERCISE`, is a `headingText` candidate: the image-stem
table cannot see a book that numbers its blocks in print, and Busy People Book 2 went unmarked until
someone read it.

**A remastered book has two answers already.** Its pages were written by the remaster, which marks
every vocabulary table `class="vocabulary"` and nothing else, so `vocabularyTableClass` is
`vocabulary`. And every study unit is labelled `Chapter NN: <the book's own name>` (for example
`Chapter 06: Lesson 1: New Friends`), so `lessonLabelWords` is `["Chapter"]`. Still open one
chapter and confirm both: the first rule lives in a prompt, and a prompt can miss.

In a remastered book the numbers line up: `Chapter 06` is `--lesson 6`, the sixth spine file, and
the deck `Chapter 06`. The book holds only its study chapters (front and back matter are left out
on purpose, see `DECISIONS.md`), so nothing shifts them. That holds for the whole-book build only;
a test build of a few chapters numbers its nav from 1.

**Open the book and check.** The counts tell you what is frequent, never what it means. A class that
appears 45 times can be the vocabulary table or it can be the page furniture, and the only way to
know is to read one.

**Write down only what you would defend.** Every hint you leave out is a check that will honestly say
it does not know. Every hint you guess at is a check that will confidently be wrong.

## 4. Draft the config, and hand it over

`book.json` lives at `.anki-builder/epubs/<hash>/book.json` and is created by the book's first
`assemble`. Add a `hints` block to it:

```json
{
  "title": "…",
  "slug": "…",
  "hints": {
    "vocabularyTableClass": "voca",
    "vocabularySubRowClass": "sub",
    "numberedBlockMarkers": [
      { "filenamePrefix": "enum", "label": "EXERCISES" },
      { "filenamePrefix": "wnum", "label": "WORD POWER" }
    ],
    "lessonLabelWords": ["Lesson", "Unit"]
  }
}
```

**Do not put anything else in `hints` expecting code to read it.** Nothing branches on a hint. If a
fact about this book really does need to change behaviour, it belongs in `invariants`, and putting it
there means adding its key to `INVARIANT_KEYS` in `src/corpus/bookConfig.js`, which is a reviewed
change to code. `assertConfigSeparation` exists to keep that honest.

**Hand the draft to the user with your reasoning, one line per hint**: what you saw, what you
concluded, and which ones you left unset and why. The unset ones matter most, because those are the
checks that will report *unknown* on this book, and the user should know that is deliberate.

**Decide where the folder numbers start.** A book's units are built into
`output/epubs/<slug>/chapter-<seq>/`, numbered from 0 in build order. If the first unit you will
build is Lesson 1 (no front-matter unit, unlike Busy People Book 1), set `"firstChapterFolder": 1` in
`output/epubs/<slug>/book.json` so Lesson N lands in `chapter-N`. Deck names do not depend on it.
It is free before the first unit is built and a migration afterwards, so settle it now.

**This file is versioned and pinned.** A book's config is not a thing to iterate on casually once
chapters have been built against it.

## 5. Draft the book profile, and check it

The profile tells every agent what this book calls its sections and what each one holds, so the
prompts can say "every section that holds model sentences" and mean this book's names. It also lets
code find a section the book prints as styled text rather than an HTML heading: without it, a role can
skip every such section and the check that a section was read never notices. Add a `profile` block to
the same library `book.json`:

```json
"profile": {
  "script": "kanji as the book prints it: the reading from its ruby goes in ttsText, and no furigana is shown",
  "sections": [
    { "name": "TARGET DIALOGUE", "holds": "dialogue" },
    { "name": "GRAMMAR", "holds": "model-sentences", "numbered": true },
    { "name": "EXERCISE", "holds": "drill", "numbered": true }
  ],
  "notation": ["~ marks a slot in a pattern or where a word attaches"],
  "confirmed": false,
  "openQuestions": ["Does SPEAKING TASK hold drills or a dialogue? Its first excerpt has both."]
}
```

`holds` is one of `model-sentences`, `dialogue`, `drill`, `vocabulary`, `explanation`, `listening`,
`reading`, `culture` or `other` (`SECTION_KINDS` in `src/corpus/bookProfile.js`). The names come
from the survey's printed-title counts and from `conventions.md` once the first `assemble` has
written it, which describes each section's markup. Write each name as the book prints it, case
included, without its number. Then check it against the whole book:

```sh
node scripts/book-profile.mjs <epubHash>
```

Free and read-only. It prints the profile as the agents will see it, names any entry that will not
load and any name that appears nowhere in the book, and counts the section titles headings alone see
against headings plus the profile. Busy People Book 2 goes from 669 to 938. It also prints a real
excerpt from the book under each label.

**Check every label against its excerpt, not its name.** A label drafted from what a heading is called
can be wrong: Busy People Book 2's "PHRASE POWER" reads like a word list, and its pages print a
numbered set of ready-made sentences, which the readers would skip as sentences and the sentence miner
would never be pointed at. The kind decides what happens to a section (model sentences are all
carded, a dialogue gives at most four lines, a word list gives words), so a wrong one loses cards
quietly. Where the excerpt leaves a label in doubt, read one more chapter's instance before deciding.

**Then the owner confirms it, before the first chapter is built.** Show them the profile, and for
every label you were unsure of, the real excerpt and what the other kind would change. Write what is
still unsettled into `openQuestions` (a list of sentences), and leave `"confirmed": false` until they
have said yes, ideally with the printed book to hand. Only then set `"confirmed": true`. Until it is,
`book-profile.mjs` and `build-base.mjs` print a warning with the open questions; neither refuses, so a
book already being built is not stopped.

## What onboarding is NOT

**It does not read the book's prose, and so it cannot tell you what the book teaches.** That is
`conventions.md`, it costs a paid whole-book pass, and it is a separate deliberate step that the
first `assemble` runs and caches. Onboarding produces structure; the paid passes produce meaning.

Keeping them apart is what makes onboarding something you can run on a book you are only considering,
which is the point: the whole survey costs nothing, so there is no reason to skip it and find out
during chapter 4 that this publisher marks its tables differently.

The book's other once-per-book paid pass is the taught index:

```sh
anki-builder epub taught-index <epubHash>
```

Build it deliberately, after the config is committed and before the first chapter. It is what the
forward-flag pass consults to judge whether an item is premature. A book without one is not blocked,
but the pass falls back to reading every later chapter on **every single lesson**, and it used to
build itself lazily, which meant a 57-chapter pass firing unasked in the middle of lesson 15's build
and exhausting the usage window with four passes queued behind it.
