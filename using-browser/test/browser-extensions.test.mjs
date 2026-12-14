import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import test from "node:test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runtimeBin = path.join(root, "scripts", "browser-runtime");
const playwrightBin = path.join(root, "scripts", "browser-playwright");
const midsceneBin = path.join(root, "scripts", "browser-midscene");

async function tempDir(prefix) {
  return mkdtemp(path.join(tmpdir(), `${prefix}-`));
}

function run(command, args, { env = {}, cwd = root, input } = {}) {
  return spawnSync(command, args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    input,
  });
}

function createLiveRuntime(t, stateDir, endpoint = "http://127.0.0.1:9333") {
  mkdirSync(stateDir, { recursive: true });
  const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
    stdio: "ignore",
  });
  t.after(() => sleeper.kill());
  writeFileSync(path.join(stateDir, "browser.pid"), `${sleeper.pid}\n`);
  writeFileSync(path.join(stateDir, "endpoint"), `${endpoint}\n`);
  return { endpoint, pid: sleeper.pid };
}

function createFakePlaywrightRunner(t, dir) {
  const runner = path.join(dir, "fake-pw.mjs");
  const logFile = path.join(dir, "pw-calls.jsonl");
  const snapFile = path.join(dir, "snap-content.yml");
  writeFileSync(
    runner,
    `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const argv = process.argv.slice(2);
appendFileSync(process.env.PW_LOG, JSON.stringify(argv) + "\\n");
if (argv[0] === "snapshot") {
  if (existsSync(process.env.PW_SNAP)) {
    process.stdout.write(readFileSync(process.env.PW_SNAP, "utf8"));
  }
  process.exit(0);
}
if (argv[0] === "click" && argv[1] === "FAIL_ME") {
  console.error("element FAIL_ME not found");
  process.exit(1);
}
console.log("ok " + argv[0]);
`
  );
  chmodSync(runner, 0o755);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { runner, logFile, snapFile };
}

test("browser-playwright snapshot --diff creates baseline, diffs, and invalidates on detach/stop/midscene", async (t) => {
  const dir = await tempDir("pw-snap-diff");
  const stateDir = path.join(dir, "state");
  createLiveRuntime(t, stateDir);
  const { runner, logFile, snapFile } = createFakePlaywrightRunner(t, dir);

  const env = {
    BROWSER_RUNTIME_STATE_DIR: stateDir,
    BROWSER_PLAYWRIGHT_RUNNER: runner,
    PW_LOG: logFile,
    PW_SNAP: snapFile,
  };

  const snap1 = [
    "- generic [ref=e1]:",
    "  - navigation [ref=e2]:",
    '    - link "Home" [ref=e3]',
    '    - link "Docs" [ref=e4]',
    "  - main [ref=e5]:",
    '    - paragraph "Count: 0" [ref=e6]',
    '    - button "Increment" [ref=e7]',
  ].join("\n") + "\n";

  const snap2 = [
    "- generic [ref=e10]:",
    "  - navigation [ref=e11]:",
    '    - link "Home" [ref=e12]',
    '    - link "Docs" [ref=e13]',
    "  - main [ref=e14]:",
    '    - paragraph "Count: 1" [ref=e15]',
    '    - button "Increment" [ref=e16]',
  ].join("\n") + "\n";

  // 1. Plain snapshot writes baseline
  writeFileSync(snapFile, snap1);
  const r1 = run(playwrightBin, ["snapshot"], { env });
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(r1.stdout, snap1);
  const baselineFile = path.join(stateDir, "last-snapshot.yml");
  assert.equal(existsSync(baselineFile), true);

  // 2. snapshot --diff emits compact diff and strips --diff before calling runner
  writeFileSync(snapFile, snap2);
  const r2 = run(playwrightBin, ["snapshot", "--diff"], { env });
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /Count: 1.*\[ref=e15\]/);
  assert.match(r2.stdout, /\.\.\. \(\d+ unchanged lines\)/);
  assert.doesNotMatch(r2.stdout, /Docs/);

  const calls = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(calls[1], ["snapshot", "--session", "shared-browser"]);

  // 3. detach clears baseline
  const rDetach = run(playwrightBin, ["detach"], { env });
  assert.equal(rDetach.status, 0, rDetach.stderr);
  assert.equal(existsSync(baselineFile), false);

  // 4. Recreate baseline, then midscene clears it
  run(playwrightBin, ["snapshot"], { env });
  assert.equal(existsSync(baselineFile), true);
  const midRunner = path.join(dir, "fake-mid.mjs");
  writeFileSync(midRunner, "#!/usr/bin/env node\nprocess.exit(0);\n");
  chmodSync(midRunner, 0o755);
  const rMid = run(midsceneBin, ["tap", "--locate", '{"prompt":"ok"}'], {
    env: { ...env, BROWSER_MIDSCENE_RUNNER: midRunner },
  });
  assert.equal(rMid.status, 0, rMid.stderr);
  assert.equal(existsSync(baselineFile), false);

  // 5. Recreate baseline, then browser-runtime stop clears it
  run(playwrightBin, ["snapshot"], { env });
  assert.equal(existsSync(baselineFile), true);
  const rStop = run(runtimeBin, ["stop"], { env });
  assert.equal(rStop.status, 0, rStop.stderr);
  assert.equal(existsSync(baselineFile), false);
});

test("browser-playwright batch runs plain lines and JSON, stays quiet on actions, and fails fast", async (t) => {
  const dir = await tempDir("pw-batch");
  const stateDir = path.join(dir, "state");
  createLiveRuntime(t, stateDir);
  const { runner, logFile, snapFile } = createFakePlaywrightRunner(t, dir);

  const env = {
    BROWSER_RUNTIME_STATE_DIR: stateDir,
    BROWSER_PLAYWRIGHT_RUNNER: runner,
    PW_LOG: logFile,
    PW_SNAP: snapFile,
  };

  writeFileSync(
    snapFile,
    '- generic [ref=e1]:\n  - button "Save" [ref=e2]\n'
  );

  // Plain lines with comments, blank lines, and quoted args
  const plainInput = [
    "# fill and click",
    "",
    'fill e1 "hello world"',
    "click e2",
    "snapshot --interactive",
  ].join("\n");

  const r1 = run(playwrightBin, ["batch"], { env, input: plainInput });
  assert.equal(r1.status, 0, r1.stderr);
  assert.doesNotMatch(r1.stdout, /ok fill/);
  assert.doesNotMatch(r1.stdout, /ok click/);
  assert.match(r1.stdout, /button "Save" \[ref=e2\]/);

  // JSON array of argv arrays
  const jsonInput = JSON.stringify([
    ["fill", "e1", "json value"],
    ["snapshot", "--max-lines", "1"],
  ]);
  const r2 = run(playwrightBin, ["batch"], { env, input: jsonInput });
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /truncated to 1 of 2 lines/);

  // Fail-fast: step 2 fails, step 3 must not run
  writeFileSync(logFile, "");
  const failInput = [
    "click e1",
    "click FAIL_ME",
    "click SHOULD_NOT_RUN",
  ].join("\n");
  const r3 = run(playwrightBin, ["batch"], { env, input: failInput });
  assert.equal(r3.status, 1);
  assert.match(r3.stderr, /batch step 2 failed/);
  assert.match(r3.stderr, /FAIL_ME/);
  const callsAfterFail = readFileSync(logFile, "utf8");
  assert.doesNotMatch(callsAfterFail, /SHOULD_NOT_RUN/);

  // Forbidden flag rejection in batch
  const forbiddenInput = 'click e1 --cdp http://127.0.0.1:9999\n';
  const r4 = run(playwrightBin, ["batch"], { env, input: forbiddenInput });
  assert.equal(r4.status, 2);
  assert.match(r4.stderr, /owns session and CDP connection flags/);
});

test("browser-runtime trace summary and dump filtering preserve plain dump compatibility", async (t) => {
  const dir = await tempDir("trace-ext");
  const stateDir = path.join(dir, "state");
  mkdirSync(stateDir, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const records = [
    { type: "request", requestId: "1", method: "GET", url: "https://app.test/index.html" },
    { type: "response", requestId: "1", status: 200, url: "https://app.test/index.html" },
    { type: "request", requestId: "2", method: "GET", url: "https://api.test/v1/items" },
    { type: "response", requestId: "2", status: 500, url: "https://api.test/v1/items" },
    { type: "request", requestId: "3", method: "GET", url: "https://api.test/v1/missing" },
    { type: "response", requestId: "3", status: 404, url: "https://api.test/v1/missing" },
    { type: "console", level: "log", args: ["booted"] },
    { type: "console", level: "warning", args: ["deprecated api"] },
    { type: "console", level: "error", args: ["Uncaught TypeError: boom"] },
  ];
  const rawJsonl = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
  writeFileSync(path.join(stateDir, "trace.jsonl"), rawJsonl);

  const env = { BROWSER_RUNTIME_STATE_DIR: stateDir };

  // Plain trace dump unchanged
  const rPlain = run(runtimeBin, ["trace", "dump"], { env });
  assert.equal(rPlain.status, 0, rPlain.stderr);
  assert.equal(rPlain.stdout, rawJsonl);

  // --errors-only
  const rErrors = run(runtimeBin, ["trace", "dump", "--errors-only"], { env });
  assert.equal(rErrors.status, 0, rErrors.stderr);
  const errLines = rErrors.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(errLines.length, 4);
  assert.equal(errLines[0].status, 500);
  assert.equal(errLines[1].status, 404);
  assert.equal(errLines[2].level, "warning");
  assert.equal(errLines[3].level, "error");

  // --filter + --limit
  const rFiltered = run(runtimeBin, ["trace", "dump", "--filter", "api\\.test", "--limit", "2"], { env });
  assert.equal(rFiltered.status, 0, rFiltered.stderr);
  const filtLines = rFiltered.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(filtLines.length, 2);
  assert.equal(filtLines[0].requestId, "3");
  assert.equal(filtLines[1].status, 404);

  // trace summary
  const rSummary = run(runtimeBin, ["trace", "summary"], { env });
  assert.equal(rSummary.status, 0, rSummary.stderr);
  assert.match(rSummary.stdout, /Requests: 3 \(responses: 3, failed: 0\)/);
  assert.match(rSummary.stdout, /2xx=1, 4xx=1, 5xx=1/);
  assert.match(rSummary.stdout, /api\.test \(2\)/);
  assert.match(rSummary.stdout, /Console: 1 error\(s\), 1 warning\(s\)/);
  assert.match(rSummary.stdout, /\[HTTP 500\] https:\/\/api\.test\/v1\/items/);
  assert.match(rSummary.stdout, /\[console\.error\] Uncaught TypeError: boom/);
});
