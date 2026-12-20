import assert from "node:assert/strict";
import { test } from "node:test";
import { guardedGitConfig } from "../../src/util/gitConfigGuard.js";

const BASE = [
  "[core]",
  "\trepositoryformatversion = 0",
  "\thooksPath = .githooks",
  "[user]",
  "\tname = Owner",
  '[remote "origin"]',
  "\turl = https://example.invalid/repo.git",
  '[branch "main"]',
  "\tremote = origin",
  "\tmerge = refs/heads/main",
  "",
].join("\n");

test("a branch another worktree pushed mid-run does not change the guarded config", () => {
  const withBranch =
    BASE +
    [
      '[branch "fix/something"]',
      "\tremote = origin",
      "\tmerge = refs/heads/fix/something",
      "",
    ].join("\n");
  assert.equal(guardedGitConfig(withBranch), guardedGitConfig(BASE));
});

test("a branch section in the middle of the file is dropped and what follows it is kept", () => {
  const text = ['[branch "a"]', "\tremote = origin", "[user]", "\tname = Owner", ""].join("\n");
  assert.equal(guardedGitConfig(text), ["[user]", "\tname = Owner", ""].join("\n"));
});

test("the changes the guard exists for still show", () => {
  const renamed = BASE.replace("name = Owner", "name = Test");
  assert.notEqual(guardedGitConfig(renamed), guardedGitConfig(BASE));
  const rehooked = BASE.replace("hooksPath = .githooks", "hooksPath = /tmp/x");
  assert.notEqual(guardedGitConfig(rehooked), guardedGitConfig(BASE));
  const unsigned = BASE + ["[commit]", "\tgpgsign = false", ""].join("\n");
  assert.notEqual(guardedGitConfig(unsigned), guardedGitConfig(BASE));
});

test("a section merely named like a branch is not dropped", () => {
  const text = ["[branchless]", "\tkey = 1", ""].join("\n");
  assert.equal(guardedGitConfig(text), text);
});

test("an unreadable config stays null, so a config that vanishes still counts as a change", () => {
  assert.equal(guardedGitConfig(null), null);
});
