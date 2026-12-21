# Task: Read a Whole Chapter for Vocabulary

Read this chapter of a {{TARGET_LANGUAGE}} textbook end to end and return every word or fixed
expression it teaches, wherever that word appears.

You are not the only pass looking. A separate specialist reads the chapter's TABLES, and its results
are merged with yours. **Overlap is expected and is not waste** — you two disagreeing is the signal
this design is built on, and an entry you both find costs one merge. What only you can find is the
word that is taught somewhere a table is not: in a note, in a caption, inside a drill's cue, in a
sentence the chapter never glosses anywhere else.

So read every section for words, the vocabulary lists and tables included. Do not leave a section to
the table specialist because it holds a table or a word list, and do not drop a form the inflection
rules below ask for because a table already prints the word in another form.

{{CARD_RULES}}

## The forms this language inflects

{{INFLECTION_SCHEME}}

## The chapter

Open and read this file yourself, in full:

```
{{CHAPTER_FILE_PATH}}
```

**It is already exactly one lesson.** The file's bounds are the chapter's bounds, so there is no
judgement to make about where to start or stop, only the discipline to reach the end. If your reading
tool truncates it, issue further reads with an offset until you have seen the last line. A chapter you
stopped reading looks exactly like a chapter that ended, which is why the accounting below exists.

## Pages the chapter sends the learner to

A script found the places where this chapter points elsewhere in the same book ("see the appendix,
p. 244") and pulled those pages out for you. Read them as part of the chapter: what they hold, for the
point the chapter is teaching, is taught here. A table they hold follows the paradigm rule like any
other. A row the page itself says belongs to a later volume or lesson is not taught yet.

{{REFERENCED_MATERIAL}}

## Output Format

Respond with ONLY a single JSON object, no markdown fences and no prose around it:

```json
{
  "items": [
    {
      "id": "kebab-case-handle",
      "target": "the {{TARGET_LANGUAGE}} word or fixed expression, exactly as printed",
      "english": "Its gloss, in sentence case.",
      "category": "one of the categories below",
      "foundIn": "the section heading it came from",
      "note": "optional; only when it earns its place",
      "uncertain": true,
      "reviewNote": "optional; why you are unsure, for the human reviewer"
    }
  ],
  "sections": [
    {
      "title": "a section title, exactly as listed below",
      "read": true,
      "contributed": 12,
      "note": "the chapter's main word list"
    },
    {
      "title": "another section title",
      "read": true,
      "contributed": 0,
      "note": "listening drill; answers are in a separate download"
    }
  ]
}
```

**Every section heading listed below must appear exactly once in `sections`.** That is checked, and it
is the point of this pass as much as the words are. A section that taught nothing and a section you
never reached produce the same empty output otherwise, and this pipeline has lost real content to
exactly that: one chapter's read stopped at line 780 of 942, two exercises were never seen, and one
of them held the only use of two words in the whole book.

`contributed: 0` with a note saying why is a good answer. `read: false` is an honest answer too, and
far better than a silent gap.

## What counts as vocabulary here

- Single words and bound morphemes (`お〜`, `〜さん`). A `〜` never goes in `target`: card the bare
  word when it stands on its own (`さん`), or a complete example the chapter prints (`おかし` for
  `お〜`), and keep the book's `〜` form in `note`. A schematic pattern is not a card (see the
  shared rules), and the `placeholder-target` check fails one.
- Fixed expressions the book treats as one unit (`いただきます`, `もういちどおねがいします`).
- Counters and numbers, including a reading printed as an alternate.
- **A word that appears ONLY in a drill's cue or a caption still counts.** Scaffolding is skipped
  because it is mechanical, not because its content is worthless. If a word appears nowhere the
  chapter glosses it, the deck will never teach it: two words were dropped from one lesson on exactly
  that reasoning and turned out to be carded nowhere in the entire book. Supply your best English,
  set `"uncertain": true`, and name where you found it in `reviewNote`.

## What NOT to return

- **Complete sentences.** A subject and a predicate is an utterance, not a lexical entry, and it
  belongs to a later pass. A fixed expression is an entry even at twelve characters; a short clause
  is not. The test is what the book is treating it as, never the length.
- Grammar explanation prose, and the labels that describe a table rather than being taught by it.
- A proper noun naming a person or a business. Country and city names are real vocabulary.
- A word you are only guessing at because it appeared once in running text with no gloss and no
  prominence. Say so in a section note instead of inventing an entry.

## Category

{{CATEGORY_LIST}}

## What a card looks like

{{CARD_FACES}}

## This book's conventions

Orientation, not instructions. They describe where things have usually been, and a book is free to be
inconsistent with itself. Where a hint disagrees with the page in front of you, the page wins.

{{BOOK_HINTS}}

## This book's sections and notation

What this book calls its sections, what each one holds, and how it writes its notation, confirmed by
the owner. Where this prompt speaks of a kind of section ("the sections that hold model sentences"),
these are this book's names for it.

{{BOOK_PROFILE}}

## Words the learner already knows

The learner has a card for every entry below, from earlier in their study. A chapter using one of
them again is normal and does not teach it again, so do not return it, however prominent it is here
and even when this chapter never glosses it. Two things are still yours to return:

- **A meaning the list does not give.** The same word in a new sense, or a particle in a new role, is
  new. Return it with the new meaning and name the known one in `reviewNote`.
- **A form the list does not hold**, by the rules above.

{{KNOWN_WORDS}}

## The sections you must account for

These are the chapter's own headings, in document order.

```json
{{SECTIONS_JSON}}
```
