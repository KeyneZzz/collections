import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const INTERACTIVE_ROLES = [
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "option",
  "slider",
  "spinbutton",
  "listbox",
  "treeitem",
];

const INTERACTIVE_ROLE_RE = new RegExp(
  `^\\s*-\\s+(?:${INTERACTIVE_ROLES.join("|")})\\b`
);

export function normalizeRef(line) {
  return line.replace(/\s*\[ref=e\d+\]/g, "");
}

function getIndent(line) {
  let count = 0;
  while (count < line.length && line[count] === " ") {
    count += 1;
  }
  return count;
}

function splitLines(text) {
  if (!text) return [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function addAncestors(lines, idx, keepSet) {
  let minIndent = getIndent(lines[idx]);
  for (let j = idx - 1; j >= 0 && minIndent > 0; j -= 1) {
    if (lines[j].trim().length === 0) continue;
    const indent = getIndent(lines[j]);
    if (indent < minIndent) {
      keepSet.add(j);
      minIndent = indent;
    }
  }
}

/**
 * Compute LCS indices between two arrays of strings using prefix/suffix trimming
 * and Myers diff (O((N+M)D)). Returns { matchedA: Set<number>, matchedB: Set<number> }.
 */
function computeLcsMatches(a, b) {
  const matchedA = new Set();
  const matchedB = new Set();

  let start = 0;
  const minLen = Math.min(a.length, b.length);
  while (start < minLen && a[start] === b[start]) {
    matchedA.add(start);
    matchedB.add(start);
    start += 1;
  }

  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    matchedA.add(endA);
    matchedB.add(endB);
    endA -= 1;
    endB -= 1;
  }

  const subA = a.slice(start, endA + 1);
  const subB = b.slice(start, endB + 1);
  const n = subA.length;
  const m = subB.length;
  if (n === 0 || m === 0) {
    return { matchedA, matchedB };
  }

  // Myers shortest edit script
  const max = n + m;
  const v = new Int32Array(2 * max + 1);
  const trace = [];

  let foundD = -1;
  for (let d = 0; d <= max; d += 1) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      const idx = k + max;
      let x;
      if (k === -d || (k !== d && v[idx - 1] < v[idx + 1])) {
        x = v[idx + 1];
      } else {
        x = v[idx - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && subA[x] === subB[y]) {
        x += 1;
        y += 1;
      }
      v[idx] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD !== -1) break;
  }

  // Backtrack to collect diagonal (matching) steps
  let x = n;
  let y = m;
  for (let d = foundD; d >= 0; d -= 1) {
    const prevV = trace[d];
    const k = x - y;
    const idx = k + max;
    let prevK;
    if (k === -d || (k !== d && prevV[idx - 1] < prevV[idx + 1])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prevV[prevK + max];
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
      matchedA.add(start + x);
      matchedB.add(start + y);
    }
    if (d > 0) {
      x = prevX;
      y = prevY;
    }
  }

  return { matchedA, matchedB };
}

export function diffSnapshots(prevText, nextText) {
  const nextLines = splitLines(nextText);
  if (!prevText || prevText.trim().length === 0) {
    const header = "(No previous snapshot baseline; showing full snapshot.)";
    return nextLines.length > 0 ? `${header}\n${nextLines.join("\n")}` : header;
  }

  const prevLines = splitLines(prevText);
  const normPrev = prevLines.map(normalizeRef);
  const normNext = nextLines.map(normalizeRef);

  const { matchedA, matchedB } = computeLcsMatches(normPrev, normNext);

  let addedCount = 0;
  let removedCount = 0;
  for (let i = 0; i < prevLines.length; i += 1) {
    if (!matchedA.has(i)) removedCount += 1;
  }

  const keepNext = new Set();
  for (let j = 0; j < nextLines.length; j += 1) {
    if (!matchedB.has(j)) {
      addedCount += 1;
      keepNext.add(j);
      addAncestors(nextLines, j, keepNext);
    }
  }

  if (addedCount === 0 && removedCount === 0) {
    return "(No changes since last snapshot.)";
  }

  if (nextLines.length > 0 && addedCount / nextLines.length > 0.6) {
    return `Diff too large; showing full snapshot.\n${nextLines.join("\n")}`;
  }

  const out = [];
  let unchanged = 0;
  for (let j = 0; j < nextLines.length; j += 1) {
    if (keepNext.has(j)) {
      if (unchanged > 0) {
        out.push(`... (${unchanged} unchanged lines)`);
        unchanged = 0;
      }
      out.push(nextLines[j]);
    } else {
      unchanged += 1;
    }
  }
  if (unchanged > 0) {
    out.push(`... (${unchanged} unchanged lines)`);
  }

  if (removedCount > 0 && addedCount === 0) {
    out.unshift(`(${removedCount} lines removed since last snapshot)`);
  }

  if (nextLines.length > 0 && out.length >= nextLines.length) {
    return `Diff too large; showing full snapshot.\n${nextLines.join("\n")}`;
  }

  return out.join("\n");
}

function projectByPredicate(text, predicate, collapsedLabel) {
  const lines = splitLines(text);
  const keep = new Set();
  for (let i = 0; i < lines.length; i += 1) {
    if (predicate(lines[i])) {
      keep.add(i);
      addAncestors(lines, i, keep);
    }
  }

  if (keep.size === 0) {
    return `(No matching lines; ${lines.length} lines omitted)`;
  }

  const out = [];
  let skipped = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (keep.has(i)) {
      if (skipped > 0) {
        out.push(`... (${skipped} ${collapsedLabel})`);
        skipped = 0;
      }
      out.push(lines[i]);
    } else {
      skipped += 1;
    }
  }
  if (skipped > 0) {
    out.push(`... (${skipped} ${collapsedLabel})`);
  }
  return out.join("\n");
}

export function filterInteractive(text) {
  return projectByPredicate(
    text,
    (line) => INTERACTIVE_ROLE_RE.test(line),
    "non-interactive lines"
  );
}

export function filterByRegex(text, pattern) {
  const regex = new RegExp(pattern, "i");
  return projectByPredicate(text, (line) => regex.test(line), "lines omitted");
}

export function capMaxLines(text, maxLines, fullSnapshotPath = "") {
  const lines = splitLines(text);
  if (lines.length <= maxLines) {
    return text;
  }
  const suffix = fullSnapshotPath ? `; full snapshot: ${fullSnapshotPath}` : "";
  return [
    ...lines.slice(0, maxLines),
    `... (truncated to ${maxLines} of ${lines.length} lines${suffix})`,
  ].join("\n");
}

export function extractSnapshotPath(stdout) {
  if (!stdout) return null;
  // Match markdown link: [Snapshot](.playwright-cli/page-....yml)
  const mdMatches = stdout.matchAll(/\]\(([^)\s]+\.ya?ml)\)/gi);
  for (const m of mdMatches) {
    if (existsSync(m[1])) return m[1];
  }
  // Match bare path tokens ending in .yml or .yaml
  const tokenMatches = stdout.matchAll(/(?:^|[\s"'`(=])([^\s"'`()[\]]+\.ya?ml)\b/gi);
  for (const m of tokenMatches) {
    if (existsSync(m[1])) return m[1];
  }
  return null;
}

export function projectSnapshot({
  rawStdout,
  baselinePath = "",
  diff = false,
  interactive = false,
  filter = "",
  maxLines = 0,
} = {}) {
  const snapshotPath = extractSnapshotPath(rawStdout);
  const snapshotText = snapshotPath
    ? readFileSync(snapshotPath, "utf8")
    : rawStdout;

  let prevText = "";
  if (diff && baselinePath && existsSync(baselinePath)) {
    prevText = readFileSync(baselinePath, "utf8");
  }

  if (baselinePath && snapshotText.trim().length > 0) {
    mkdirSync(dirname(baselinePath), { recursive: true });
    writeFileSync(baselinePath, snapshotText, "utf8");
  }

  const hasProjection = Boolean(diff || interactive || filter || maxLines > 0);
  if (!hasProjection) {
    return rawStdout;
  }

  let output = snapshotText;
  if (diff) {
    output = diffSnapshots(prevText, output);
  }
  if (interactive) {
    output = filterInteractive(output);
  }
  if (filter) {
    output = filterByRegex(output, filter);
  }
  if (maxLines > 0) {
    output = capMaxLines(output, maxLines, snapshotPath ?? "");
  }

  if (snapshotPath && !output.includes(snapshotPath)) {
    output = `${output}\nFull snapshot: ${snapshotPath}`;
  }

  return output;
}

function parseCliArgs(argv) {
  const opts = {
    baseline: "",
    diff: false,
    interactive: false,
    filter: "",
    maxLines: 0,
    input: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--diff") {
      opts.diff = true;
    } else if (arg === "--interactive") {
      opts.interactive = true;
    } else if (arg === "--baseline") {
      opts.baseline = argv[++i] ?? "";
    } else if (arg === "--filter") {
      opts.filter = argv[++i] ?? "";
    } else if (arg === "--max-lines") {
      const val = Number.parseInt(argv[++i] ?? "", 10);
      if (!Number.isFinite(val) || val <= 0) {
        throw new Error("--max-lines requires a positive integer");
      }
      opts.maxLines = val;
    } else if (arg === "--input") {
      opts.input = argv[++i] ?? "";
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return opts;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const rawStdout = opts.input
    ? readFileSync(opts.input, "utf8")
    : readFileSync(0, "utf8");
  const result = projectSnapshot({
    rawStdout,
    baselinePath: opts.baseline,
    diff: opts.diff,
    interactive: opts.interactive,
    filter: opts.filter,
    maxLines: opts.maxLines,
  });
  process.stdout.write(result.endsWith("\n") || result === "" ? result : `${result}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
