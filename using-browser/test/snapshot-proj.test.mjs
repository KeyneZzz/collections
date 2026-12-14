import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  capMaxLines,
  diffSnapshots,
  extractSnapshotPath,
  filterByRegex,
  filterInteractive,
  normalizeRef,
  projectSnapshot,
} from "../scripts/snapshot-proj.mjs";

const SAMPLE_SNAPSHOT = [
  "- generic [ref=e1]:",
  "  - banner [ref=e2]:",
  '    - heading "Dashboard" [ref=e3]',
  '    - paragraph "Welcome back" [ref=e4]',
  "  - navigation [ref=e5]:",
  '    - link "Home" [ref=e6]',
  '    - link "Settings" [ref=e7]',
  "  - main [ref=e8]:",
  '    - paragraph "Status: Ready" [ref=e9]',
  '    - textbox "Search" [ref=e10]',
  '    - button "Submit" [ref=e11]',
  '    - paragraph "Footer note" [ref=e12]',
].join("\n");

test("normalizeRef strips [ref=eN] without altering structure", () => {
  assert.equal(normalizeRef('  - button "Submit" [ref=e42]'), '  - button "Submit"');
  assert.equal(normalizeRef("  - generic [ref=e1]:"), "  - generic:");
});

test("diffSnapshots ignores ref renumbering and preserves ancestors for real changes", () => {
  const next = [
    "- generic [ref=e100]:",
    "  - banner [ref=e101]:",
    '    - heading "Dashboard" [ref=e102]',
    '    - paragraph "Welcome back" [ref=e103]',
    "  - navigation [ref=e104]:",
    '    - link "Home" [ref=e105]',
    '    - link "Settings" [ref=e106]',
    "  - main [ref=e107]:",
    '    - paragraph "Status: Done" [ref=e108]',
    '    - textbox "Search" [ref=e109]',
    '    - button "Submit" [ref=e110]',
    '    - paragraph "Footer note" [ref=e111]',
  ].join("\n");

  const diff = diffSnapshots(SAMPLE_SNAPSHOT, next);
  assert.match(diff, /- generic \[ref=e100\]:/);
  assert.match(diff, /  - main \[ref=e107\]:/);
  assert.match(diff, /    - paragraph "Status: Done" \[ref=e108\]/);
  assert.match(diff, /\.\.\. \(\d+ unchanged lines\)/);
  assert.doesNotMatch(diff, /Welcome back/);
  assert.doesNotMatch(diff, /Settings/);
});

test("diffSnapshots reports no changes when only refs change", () => {
  const renumbered = SAMPLE_SNAPSHOT.replace(/\[ref=e(\d+)\]/g, (_, n) => `[ref=e${Number(n) + 50}]`);
  assert.equal(diffSnapshots(SAMPLE_SNAPSHOT, renumbered), "(No changes since last snapshot.)");
});

test("diffSnapshots shows full snapshot with note when no baseline exists", () => {
  const out = diffSnapshots("", SAMPLE_SNAPSHOT);
  assert.match(out, /^.*No previous snapshot baseline/);
  assert.match(out, /button "Submit" \[ref=e11\]/);
});

test("diffSnapshots falls back to full snapshot when diff is too large", () => {
  const completelyDifferent = [
    "- generic [ref=e1]:",
    '  - heading "New Page" [ref=e2]',
    '  - paragraph "Alpha" [ref=e3]',
    '  - paragraph "Beta" [ref=e4]',
    '  - paragraph "Gamma" [ref=e5]',
    '  - button "Go" [ref=e6]',
  ].join("\n");

  const out = diffSnapshots(SAMPLE_SNAPSHOT, completelyDifferent);
  assert.equal(out.split("\n")[0], "Diff too large; showing full snapshot.");
  assert.match(out, /button "Go" \[ref=e6\]/);
});

test("filterInteractive keeps interactive roles and minimal ancestor path", () => {
  const out = filterInteractive(SAMPLE_SNAPSHOT);
  assert.match(out, /- generic \[ref=e1\]:/);
  assert.match(out, /  - navigation \[ref=e5\]:/);
  assert.match(out, /    - link "Home" \[ref=e6\]/);
  assert.match(out, /    - link "Settings" \[ref=e7\]/);
  assert.match(out, /  - main \[ref=e8\]:/);
  assert.match(out, /    - textbox "Search" \[ref=e10\]/);
  assert.match(out, /    - button "Submit" \[ref=e11\]/);
  assert.match(out, /\.\.\. \(\d+ non-interactive lines\)/);
  assert.doesNotMatch(out, /Welcome back/);
  assert.doesNotMatch(out, /Footer note/);
});

test("filterByRegex matches case-insensitively and preserves ancestor path", () => {
  const out = filterByRegex(SAMPLE_SNAPSHOT, "settings");
  assert.match(out, /- generic \[ref=e1\]:/);
  assert.match(out, /  - navigation \[ref=e5\]:/);
  assert.match(out, /    - link "Settings" \[ref=e7\]/);
  assert.doesNotMatch(out, /Submit/);
});

test("capMaxLines truncates and includes full snapshot path", () => {
  const out = capMaxLines(SAMPLE_SNAPSHOT, 3, ".playwright-cli/page-1.yml");
  const lines = out.split("\n");
  assert.equal(lines.length, 4);
  assert.match(lines[3], /truncated to 3 of 12 lines; full snapshot: \.playwright-cli\/page-1\.yml/);
});

test("projectSnapshot reads referenced yml file, updates baseline, and appends path", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "snap-proj-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const ymlPath = path.join(dir, "page-1.yml");
  const baselinePath = path.join(dir, "last-snapshot.yml");
  writeFileSync(ymlPath, `${SAMPLE_SNAPSHOT}\n`);

  const cliStdout = `### Snapshot\n- [Snapshot](${ymlPath})\n`;
  assert.equal(extractSnapshotPath(cliStdout), ymlPath);

  const out = projectSnapshot({
    rawStdout: cliStdout,
    baselinePath,
    interactive: true,
  });
  assert.match(out, /button "Submit" \[ref=e11\]/);
  assert.match(out, new RegExp(`Full snapshot: ${ymlPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.equal(readFileSync(baselinePath, "utf8").trim(), SAMPLE_SNAPSHOT);
});
