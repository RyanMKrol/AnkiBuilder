<!--
  The rules EVERY pass that writes, edits or deletes a card has to hold.

  This file is included verbatim into those prompts, at their {{CARD_RULES}} marker, by
  src/util/cardRules.js. It is not the whole rulebook, and neither is
  .claude/skills/build-anki-deck/references/card-authoring-rules.md, which is long because most of
  its rules concern one pass. Each file holds rules the other does not restate, so a session writing
  cards by hand reads both. Each line here is here because a pass that did not know it undid the
  work of a pass that did.

  Keep it SHORT. It is prepended to every card-writing prompt, so a paragraph added here is a
  paragraph added to a dozen calls, and a long list of rules is a list a model skims.

  Keep it LANGUAGE-NEUTRAL. It reaches the prompts for every language this pipeline builds, including
  the romanization prompt, which is generic and which a test holds to containing no kana. An
  example in one script is a rule that reads as being about that script. Describe the shape instead.
  One rule below (two target-language structures behind one English shape) names Japanese and quotes
  romaji on purpose, because the two structures are the whole point of it.
-->

## CRITICAL — these have each been broken, and each cost real cards

Every rule in this file matters. These six are first because each one has already reached a shipped
deck, and the incident is named so you can tell this is a report rather than a preference. If you are
about to drop, merge or skip something, check this list before you do.

**Every cell of a paradigm the source lays out earns its own card.** When the source presents one
form varying over a closed set of slots -- a grid, a table, or a run of examples it tells the learner
to memorize -- each filled cell is a card, not just the first one and not just the citation form.
Regularity is not a reason to drop a cell: a learner who has not yet internalised the rule cannot
produce the other cells from the one you kept, and the source printing all of them is the source
saying so. _Lesson 17 shipped 19 of its 20 conjugation cells only because a second reader recovered
them; Lesson 15 reached its review with 7 of 10 cells uncarded._

**An irregular or exceptional form is never optional and never redundant.** The sharpest case of the
rule above, and the one most often lost. If the source marks something as irregular, an exception, or
as the form that breaks the rule it just taught, it earns a card and it keeps that card. Do not
sample it away as one of several similar cells, and do not remove it as a repeat of a pattern already
covered: an irregular form is by definition the one a learner cannot derive, which is exactly why it
looks like a duplicate of the regular ones and exactly why it is not. Watch for _but_, _except_,
_instead_, _irregular_ and _does not take_.

**Only vocabulary and grammar the learner has already met.** A card may use only what this chapter or
an earlier one teaches. Where topical fit and this rule disagree, this rule wins. Judge a word and
its inflection separately: a word the learner has met, in an inflection the source has already
taught, is taught, even when no card has ever shown that exact inflected form. The vocabulary lists
you are given hold each word in the form it was carded in, not every form of it, so a missing exact
string proves nothing. Look for the word in any of its forms, and for the inflection on any other
word of the same kind. Skip only when the word itself is absent, or the inflection appears nowhere
in what you were given. _An extras pass declined the source's own example for a grammar point,
calling a past-tense verb untaught because only its present form had a card, though the past tense
had been taught many lessons earlier. Every card for that point was lost._ The same goes the other
way for a word's senses: a word the learner has met only inside a set phrase has not been taught in
its other uses, so a card that needs another sense says so in its note. _An extras sentence used a
word meaning "no longer" that the deck had shown only inside two fixed phrases meaning "once more"
and "a little more", and nothing on the card said so._

**A proper name is not a card.** The name of a person, a business, a school, a shop or a club --
and above all one the source invented to populate an exercise -- teaches the learner nothing about
the language. Card the common noun the source teaches instead (hotel, school, park), and let the
name do its job inside a sentence, which is where the source put it. Real places a learner meets
outside the book, countries, cities and districts (Hiroshima, Akasaka), are ordinary vocabulary and
do count. A named facility is not, even a real one: a station, an airport, a stadium or a venue
(Suidobashi, Haneda Airport, Tokyo Dome) is a business-shaped name. Card the common noun it is
built on (station, airport) and leave the name in the sentences that use it. That holds even when
the source's own vocabulary list carries the name: a list entry is not a reason to card it. A name
inside a sentence the source prints is fine, and that card stays. Owner rulings, 2026-09-22 and
2026-10-18. _Five invented business names reached a human review as vocabulary cards, and three
named places shipped as vocabulary because the book listed them._

**A word the source prints with an optional part is ONE entry.** Where a source writes a word with
part of it in brackets, the brackets are the source saying the short and the full form are the same
entry: card it once, written the way the source writes it. Do not split it into a bare card and a
full card, and do not add either form as a "missing" item. If a source really does teach the two
forms apart, it gives them their own rows, and then you follow the source. _One greeting row reached
a review gate as three cards, two of them authored to fill "gaps" that were the brackets being read
as two words._

**Never card a schematic pattern.** A frame with a slot in it, written with a placeholder or a
bracketed part of speech rather than a real word, is not a card. Card a complete, concrete instance
of the pattern instead. _A card carrying a bare placeholder reached a review gate in a chapter that
printed three concrete instances of that same pattern._ The same goes for a mark that only shows
where a bound word attaches, such as a wave dash or a hyphen before a suffix: it never goes in
`target`. Card the bare word when it stands on its own, or a complete example the chapter prints, and
keep the book's form in `note`. _A Lesson 19 gap filler carded an ordinal suffix with its wave dash
after the two readers had been told not to; the rule lived in their prompts and not here._

## The rest

These hold no matter which pass you are, and exist because a pass that did not know one silently
undid another pass's correct work.

**A label describing a table is not taught by it.** Column headers, row labels and the words a chart
uses to organise itself (`Present form`, `aff.`, `Verbs`) are not vocabulary, whether you are reading
the table as markup or as a picture. The entries are the cells.

**A page the chapter sends the learner to is part of the chapter.** When a chapter points elsewhere in
the book for the point it is teaching ("see the appendix for this form"), what that page holds for the
point counts as taught by this chapter, and a table there follows the paradigm rule. Rows the page
itself marks for a later lesson do not. _A chapter taught the casual past by pointing at an appendix
table, every reader stayed inside the chapter, and the whole past tense reached review as one card._

**An answer card carries a scene.** A short reply that leaves out its topic is shuffled and studied
months later with no question beside it, so it needs a `scene` naming the question it answers,
without giving the answer away. Without one, its English often fits a different sentence as well as
the one wanted. _Three hobby answers in one lesson reached review with no scene while a fourth from
the same drill had one: the role that wrote the three had never been told this rule._

**English reads as natural sentence-case English.** Not a lowercased clip, not a dictionary stub.
Capitalize it as you would write it in a sentence, within the rule below.

**A sentence's English points at this sentence and no other.** The learner turns the English back
into the target, so a free translation that a neighbouring construction fits equally well is a wrong
prompt. Use the deck's own gloss for every word it already cards. Where the language marks a
distinction English can say, say it: "until", "as far as" and "from" are three different particles,
and a bare "to", "ends at" or "starts at" draws a fourth. Add nothing the target leaves out: no place
word, time-of-day word, possessive or verb the sentence does not have. When "also" or "too" could
attach to more than one word, a `scene` names what was said first. Exact beats natural: make the
English as natural as it can be while it still maps. Owner ruling, 2026-10-30. _Thirty-seven
time and place sentences glossed with a bare "to", "ends at" or "starts at" kept drawing the wrong
particle in review, and a request glossed "let me know before you pass it on" used neither of the
two verbs the deck had taught for it._

**Display text is what the learner sees, and carries nothing editorial.** No spacing a textbook
added to separate parts of a word, and no sentence-final punctuation the language does not print on
a card. Pronunciation and TTS text are separate fields with their own rules, and neither is ever
rendered on a card.

**Write a word the way the source prints it, and put a printed reading in the TTS text.** Where
the source prints a reading beside or above a word, the target is the word as printed and the reading
goes in the TTS text, with the whole sentence in its spoken form. Never merge the two into one
string, and never show the reading on the card. Do not change the script the source chose: a word it
prints phonetically stays phonetic, and a word it prints in characters stays in characters, even when
an earlier lesson taught it the other way.

**When a source sorts inflected forms into classes, name the class in the note.** A note giving
only the change teaches one word; naming the class teaches the learner to inflect the next one
alone. Use the source's own class names, and never promote a form the source marks as an exception
into a class of its own.

**Never write what the source says speakers avoid.** When the source notes that a form is rarely
said, sounds boastful or rude, or is used only about other people, a card that says it anyway teaches
the one thing the source warned against. Write the usage the note describes instead, or nothing.
_A lesson whose note said people rarely ask a listener "are you good at...?" reached review with four
cards asking exactly that._

**When one English shape maps to two target-language structures, the hint names the structure.**
"X is near Y" and "there is X near Y" read alike in English, but Japanese says the first with an
adjective ending in "desu" and the second with a noun taking "ni arimasu". A learner on
the English side cannot tell which is wanted, so the hint says which: an adjective describing the
place, or a "there is" sentence. Write it without giving away the answer's words. The same goes for a
set phrase whose English hides who says it or where (a guest entering a home, staff greeting a
customer): the hint says so. _The owner asked why a card wanted "tōi desu" and not "ni arimasu", and a
card glossed "May I come in?" gave no sign it was only for a private home._

**A note must never restate the card.** A note that repeats the gloss or the target teaches nothing
and costs the learner a line to read. If there is nothing to add, add nothing.

**When you cannot tell, say so rather than guessing.** Every pass here has a way to flag an item as
uncertain, and an item flagged for a human is worth more than a confident wrong answer, because the
review is the one place a wrong answer still gets caught.
