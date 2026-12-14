# Playwright Adapter

`scripts/browser-playwright` is the default deterministic interaction engine. It
attaches Playwright to the shared Chrome/CDP session owned by
`browser-runtime`, instead of letting Playwright launch its own browser.

## How it attaches

`@playwright/cli` routes actions through a **named daemon session**: the
session is created once by `attach --cdp <endpoint>`, and every later command
carries `--session <name>` to reach it over the daemon's socket. On every
action the wrapper:

1. Resolves the current endpoint from `browser-runtime endpoint` (lock bypassed,
   since the shared runtime is already running).
2. Writes a deterministic session descriptor to the runtime state dir
   (`playwright-session.json`) recording `attached`, `session`, `endpoint`, and
   `attachedAt`.
3. Exports `BROWSER_PLAYWRIGHT_CDP_ENDPOINT`, `PLAYWRIGHT_CDP_ENDPOINT`, and
   `BROWSER_PLAYWRIGHT_SESSION_NAME` for the upstream CLI.
4. Runs the upstream command with `--session <name>`. When the CLI reports the
   session `is not open` (fresh runtime, a restart, or an idle daemon exit),
   the wrapper attaches the session with `--cdp <endpoint>` and retries the
   command once.

The wrapper subcommands drive the real CLI session: `attach` creates it
against the shared endpoint (the CLI saves the initial snapshot under
`.playwright-cli/` in the working directory), `detach` stops the session
daemon and removes the descriptor.

It rejects any caller-supplied `--cdp*`, `--endpoint`, `--session`, `-s*`,
`--browser*`, `--user-data-dir`, `--port`, or lifecycle verb (`open`, `close`,
…) — those are owned by the shared runtime.

## Session model

- Default session name: `shared-browser`. Override with
  `BROWSER_PLAYWRIGHT_SESSION`.
- `status` prints the current session descriptor; `attach` writes it; `detach`
  removes it. Detach at the start of a new task before `restart`.

## Install / readiness

Playwright is **not** bundled. Before the first Playwright action in a task, probe
once and cache the result:

```bash
command -v playwright-cli >/dev/null 2>&1 && echo READY || echo MISSING
```

If `MISSING`, either:

- Install: `npm i -g @playwright/cli` — it attaches to the shared Chrome over
  CDP, so no browser download is needed, or
- Pin a package for the adapter to fetch on demand:

  ```bash
  export BROWSER_PLAYWRIGHT_PACKAGE='@playwright/cli@<exact-version>'
  scripts/browser-playwright snapshot
  ```

  `BROWSER_PLAYWRIGHT_PACKAGE` must be an exact spec (`name@x.y.z`); the adapter
  refuses ranges. The classic `playwright` package is **not** a substitute: its
  CLI lacks the `snapshot`/`click`/`fill` verb set this adapter is built on.

If Playwright is unavailable, fall back to read-only CDP diagnostics and
controlled `eval`, and surface the limitation. Do not retry the probe before
every action.

## Runner escape hatch

`BROWSER_PLAYWRIGHT_RUNNER` overrides the executable the adapter invokes, while
preserving the injected environment and arguments. Useful for test harnesses or
local integration layers. Not for normal use.

## Snapshot projection & incremental diff

`scripts/browser-playwright snapshot` accepts optional wrapper flags (stripped
before calling `@playwright/cli`):

- `--diff` — compare against `last-snapshot.yml` in the runtime state dir.
  Strips `[ref=eN]` before diffing so ref renumbering does not cause false
  diffs, preserves minimal ancestor context, collapses unchanged regions, and
  falls back to the full snapshot when the diff is too large.
- `--interactive` — keep only interactive control roles (`button`, `link`,
  `textbox`, `searchbox`, `combobox`, `checkbox`, `radio`, `switch`, `tab`,
  `menuitem`, `option`, `slider`, `spinbutton`, `listbox`, `treeitem`) plus
  their minimal ancestor path.
- `--filter <regex>` — case-insensitive line filter plus minimal ancestor path.
- `--max-lines <N>` — cap output to `N` lines with a truncation notice and the
  full snapshot file path.

Every successful `snapshot` refreshes `last-snapshot.yml`. The baseline is
automatically cleared on `browser-runtime restart`, `stop`, `connect`,
`browser-playwright detach`, and any `browser-midscene` action.

## Batch execution

`scripts/browser-playwright batch` reads newline-delimited commands (ignoring
blank lines and `#` comments) or a JSON array of argv arrays from stdin and runs
them sequentially under a single operation lock:

- Each step is validated against the same forbidden flag/lifecycle rules.
- Intermediate action steps (`click`, `fill`, `press`, `type`, `hover`, `goto`,
  `wait*`, etc.) stay quiet on success; observation steps (`snapshot`, etc.)
  emit their output.
- Fail-fast: on the first non-zero exit, execution stops immediately and reports
  the 1-based step index, command, and error output.

## Interaction discipline

- Capture a fresh `snapshot` (or `snapshot --interactive`) before acting; use
  `snapshot --diff` after actions; do not rely on stale refs.
- Identify targets by role, accessible name, visible text, or a stable selector
  — not by fragile DOM paths.
- Prefer `click`/`fill`/`hover`/keyboard over `eval`. `eval` is the last resort
  (see SKILL.md "Browser Operation Boundary").
