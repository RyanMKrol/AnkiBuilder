# Book series, and prompts that fit any book (December 2026)

Two owner requests from 2026-12-21, scoped together because both decide how Busy People Book 2 is
built. Both are built: the series on `feat/book-series`, merged 2026-12-21 with Book 2 declared to
follow Book 1, and the book profile and the kanji rule below, approved by the owner on 2026-12-21
and built the same day.

## Part 1: a book can follow another book

### The problem

Book 2 is written for someone who has finished Book 1. Collections are isolated, so the pipeline
could not know that: its passes would be told Book 2's Lesson 1 is the first lesson with no earlier
vocabulary, under a rule to skip any sentence that needs an untaught word.

Sentences the first lessons of Book 2 print that use a word "never taught", by a free count over the
book's own text (Book 1 teaches 2,220 words and forms):

| Lesson | Sentences | Book 2 alone | With Book 1 |
| ------ | --------- | ------------ | ----------- |
| 1      | 55        | 54           | 8           |
| 2      | 50        | 47           | 13          |
| 3      | 71        | 65           | 28          |

The count looks for whole taught forms inside a sentence, so part of what is left in Lessons 2 and 3
is kanji (Book 1's cards are kana) and inflected forms.

### The design

The later book says what it follows, once, in `output/epubs/<slug>/book.json`:

```json
"series": { "follows": "japanese-for-busy-people-book-1-kana" }
```

`src/cards/series.js` resolves that into the volumes before this one, oldest first. It is a statement
about the learner, so what crosses over is what the learner knows:

| Uses the earlier volume                                      | Stays separate                     |
| ------------------------------------------------------------ | ---------------------------------- |
| words the five extras roles may use                          | folders, decks, guids, delivery    |
| "already taught" flags, exact repeats and near misses        | the dedup library on disk          |
| "too early" flags (they get the earlier book's taught index) | duplicate and collision checks     |
| verb forms a new verb is owed                                | card notes (never cite the volume) |
| the `untaught-words` and `carried-forms` checks              | anything in the earlier volume     |

A declaration that cannot be followed stops the build. Ignoring it would build a beginner's deck and
nothing in the output would show it.

Most callers needed no change, because they already go through two loaders in
`src/cards/earlierUnits.js`, and the series is added there.

### Dry runs on Book 2 Lesson 1

Real agent runs into a scratch folder, nothing written to `output/`. The extras phase was run twice
on the same base unit, once as a book on its own and once following Book 1.

|                                                     | Book 2 alone | With Book 1 |
| --------------------------------------------------- | ------------ | ----------- |
| Extras produced                                     | 84           | 113         |
| Different sentences taken from the book's own pages | 3            | 41          |
| Sentences the taught-word check flags               | 75           | 15          |
| Repeats cut by the two dedup passes                 | 0            | 13          |

Alone, the miners skipped the book's own examples and gave the missing words as the reason: すき
(suki, "like"), なに (nani, "what") and かう (kau, "buy") were all "not in any earlier lesson". Of the
15 still flagged with Book 1, 7 are flagged only for a digit or a full stop.

The "is this too early?" pass changed little: 18 flags alone, 15 with Book 1.

One thing to watch at review. Roles take the meaning of a known word from the earlier card. Book 1
teaches それから (sore kara) as "Also", so two new cards translated it that way where the sentence
means "then".

### Phase 1 did not know the known words either

The dry run of the base unit made 93 cards and 43 were exact repeats of a Book 1 word. This turned
out not to be about the series. Inside Book 1, phase 1 made 696 cards for Lessons 18 to 24, 296 of
them repeated an earlier card, and the reviews cut 282 of those by hand. The 14 kept were all the
same spelling in a different meaning.

The chapter reader and the gap filler are now shown the list of known words (branch
`feat/known-words`, on top of the series branch). The coverage adversary is not, so its reading stays
independent.

| Chapter reader   | Items before | Repeats before | Items after | Repeats after |
| ---------------- | ------------ | -------------- | ----------- | ------------- |
| Book 2 Lesson 1  | 85           | 35             | 53          | 4             |
| Book 1 Lesson 20 | 81           | 26             | 76          | 2             |

For Book 2 Lesson 1 the gap filler then declined all 33 gaps it was given, 31 of them known words.
The base unit came to 64 cards with 8 repeats. One word the first run had was missing: テニス
(tenisu, "tennis"), which Book 1 uses and does not teach.

A full shadow run of Lesson 20 with the new prompts kept the chapter reader at 3 repeats in 130
items, and the gap filler declined 28 known words. The run as a whole made 259 cards, against 79 in
the reviewed lesson, for a reason that is already on `main`: since 2026-10-15 a chapter's page
references are followed, and Lesson 20 cites the counter tables at the back of the book. The table
specialist, whose prompt did not change, went from 79 items to 219. Of the 28 reviewed cards the run
did not make, 23 are there under the appendix's spelling, with an optional (かん) (kan, "for a period
of") after the count. Expect a lesson that cites a big appendix table to need heavy cutting at the
first review.

## Part 2: prompts and code that assume one book

### What the whole-book step produces, and who gets it

There is already a first step that reads the entire book. It writes three things:

1. **Hints** in the library's `book.json`, drafted from a free survey and confirmed by the owner.
2. **`conventions.md`**, a paid read of every chapter (88 KB for Book 2): how the book marks blanks,
   dialogues, drills, suffixes, verb classes, and where its pictures hold content.
3. **`taught-index.json`**, a paid list of what each chapter teaches.

The gap is in the handing over. The pipeline was rewritten in September as twelve narrow roles, and
the conventions were never connected to them:

| Reader                                      | Hints | Conventions |
| ------------------------------------------- | ----- | ----------- |
| old single extraction prompt (v1)           | no    | yes         |
| forward flags, study-order sort             | no    | yes         |
| chapter reader, table and image specialists | yes   | no          |
| coverage adversary, gap filler              | no    | no          |
| all five extras roles                       | no    | no          |

And until 2026-12-21 the hints that did arrive were partly unreadable: a list of markers printed as
`[object Object],[object Object]`.

### How widespread the one-book wording is

- **One prompt depends on it.** The example-sentence miner's instructions, examples and answer format
  are all written in terms of Key Sentences, Target Dialogue and Speaking Practice.
- **Three use Book 1's headings in an example only** (chapter reader, exercise miner, coverage
  adversary), and the gap author names Key Sentences once. A model can carry an example's words over,
  so they are worth changing, but the instructions themselves hold for any book.
- **The code does not branch on a book's section names.** What it does assume is that a section title
  is an HTML heading, and that is the larger problem.

### Sections the code cannot see

Two roles must account for every section, so that a skipped one is noticed. The list they are given
is the chapter's `<h1>` to `<h6>` elements. Section names printed across each book:

| Book   | Printed | Marked up as headings |
| ------ | ------- | --------------------- |
| Book 1 | 397     | 372 (94%)             |
| Book 2 | 487     | 329 (68%)             |

In Book 2 the invisible ones include every Speaking Practice, Speaking Task, Listening Task and
Reading Task, and 27 of the exercises. A role could skip any of them and the check would pass.

### Proposal: a book profile

Add one structured block to the library's `book.json`, drafted by the whole-book step and confirmed
by the owner, and give it to every role.

```json
"profile": {
  "script": "kanji as printed",
  "sections": [
    { "name": "TARGET DIALOGUE", "holds": "dialogue" },
    { "name": "GRAMMAR", "holds": "model-sentences" },
    { "name": "EXERCISE", "holds": "drill", "numbered": true },
    { "name": "SPEAKING PRACTICE", "holds": "dialogue" },
    { "name": "WORD POWER", "holds": "vocabulary" }
  ],
  "notation": ["a leading ~ marks a suffix", "(お) in brackets is an optional prefix"]
}
```

1. **Code finds sections by the profile's names** as well as by heading tags, so the accounting
   covers the whole chapter. A name that matches nothing in the book is reported when the profile is
   written, which makes a wrong entry visible for free.
2. **Prompts speak in kinds, not names**: "every section that holds model sentences", with this
   book's own names filled in from the profile.
3. **Onboarding drafts it** from `conventions.md`, which already contains nearly all of it.

The test is a shadow run of a reviewed Book 1 lesson, which must not get worse, and Book 2 Lesson 1.

### What "kanji as printed" needs

The owner ruled on 2026-12-21 that Book 2's cards use kanji where the book does. Its vocabulary
tables and all of Lesson 1 are kana, and sentences print kanji from Lesson 2, so this has to be in
place before Lesson 2:

1. **The rule itself.** Only the old v1 prompt says what to do with a word printed with its reading
   above it. The shared card rules need it: the target is written as the book prints it, and the
   reading goes in `ttsText`. The card still shows no furigana.
2. **The taught-word check has to compare readings.** `findUnteachable` looks at the target only, so
   友だち (tomodachi, "friend") would be reported as untaught although Book 1 teaches ともだち.
   Checking the `ttsText` when there is one fixes that, and the digit false alarms above.
