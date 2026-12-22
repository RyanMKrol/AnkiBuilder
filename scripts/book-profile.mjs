#!/usr/bin/env node
// Checks a book's profile (the `profile` block in its library book.json) against the book itself.
//
// Usage:
//   node scripts/book-profile.mjs <epubHash>
//
// Free and read-only. Prints the profile as the agents will see it, any entry that will not load,
// each section name that matches nothing in the book (a typo or a guess), and how many section titles
// the chapters' headings see on their own against headings plus the profile's printed names. Run it
// after drafting or editing a profile (.claude/skills/onboard-epub/SKILL.md).
//
// It also prints a real excerpt from the book under each section's label, so the label can be checked
// against what the pages hold rather than what the heading is called, and says whether the owner has
// confirmed the profile and what is still open.
import { existsSync } from "fs";
import { listChapters, readChapter } from "../src/corpus/epubArchive.js";
import { libraryEpubPath, loadBookMeta } from "../src/corpus/epubLibrary.js";
import {
  bookProfile,
  renderBookProfile,
  unconfirmedProfileWarning,
  unmatchedSectionNames,
} from "../src/corpus/bookProfile.js";
import { parseHeadings, parseSections, sectionSamples } from "../src/corpus/chapterOutline.js";
import { checkScriptArgs } from "../src/cli/scriptArgs.js";

const { positional } = checkScriptArgs(process.argv.slice(2), { script: import.meta.url });
const hash = positional[0];
if (!hash) {
  console.error("usage: book-profile.mjs <epubHash>");
  process.exit(2);
}
const meta = loadBookMeta(hash);
const epubPath = libraryEpubPath(hash);
if (!meta || !epubPath || !existsSync(epubPath)) {
  console.error(`no book with hash ${hash} in the library`);
  process.exit(2);
}
const profile = bookProfile(meta);
if (!profile) {
  console.log(`${hash} has no profile yet. Draft one (onboard-epub SKILL.md, step 5).`);
  process.exit(1);
}

console.log(renderBookProfile(profile));
const htmls = listChapters(epubPath).chapters.map((c) => {
  try {
    return readChapter(epubPath, c.number);
  } catch {
    return "";
  }
});

let problems = 0;
for (const p of profile.problems) {
  console.log(`\n✗ ${p}`);
  problems++;
}
for (const name of unmatchedSectionNames(profile, htmls)) {
  console.log(`\n✗ "${name}" appears nowhere in the book as a heading or a printed title`);
  problems++;
}
console.log("\nWhat each section holds in the book (check the label against the excerpt):");
for (const { name, holds, chapter, excerpt } of sectionSamples(htmls, profile)) {
  console.log(`\n  ${name} → ${holds}`);
  console.log(excerpt ? `    chapter ${chapter}: ${excerpt}` : "    (no excerpt found)");
}
const headings = htmls.reduce((n, html) => n + parseHeadings(html).length, 0);
const sections = htmls.reduce((n, html) => n + parseSections(html, profile).length, 0);
console.log(
  `\nsection titles across the book: ${headings} from headings alone, ${sections} with the profile's printed names`,
);
console.log(
  `\n${unconfirmedProfileWarning(profile) ?? "✓ The owner has confirmed this profile against the book."}`,
);
process.exit(problems ? 1 : 0);
