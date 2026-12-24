# opencode-live-review

**English** | [Русский](README.ru.md)

Passive observer of AI agent work inside **OpenCode V2 Desktop** (Rune). The plugin shows the development process in real time inside the chat window: which files the agent reads and changes, which commands it runs, how it tests, and where time and tokens go.

> Status: active development (V1, verified on OpenCode 2.6.6 / Windows 11).

## What it does

- **Floating panel** inside the OpenCode Desktop chat window: drag anywhere, resize, collapse, dock to edges, geometry persists between launches, auto-binds to the active session, native OpenCode themes.
- **Live Diff** - file changes appear right after they happen, not at the end of the agent turn:
  - per-change line diffs via the native `ui.diffView` (unified or split), with line numbers, context and syntax highlighting;
  - intermediate states preserved: five edits to one method are five separate records;
  - Follow Agent (auto-switch to the file being edited) with pause, prev/next navigation, path filter;
  - session-total diff (accumulated per file) in addition to per-change diffs;
  - no Git repository required;
  - changes made through terminal commands (PowerShell, Python, code generators) are captured by a dedicated file-system watcher;
  - change origin is clearly separated: **confirmed** (the agent's edit/write tool declared the file) vs **heuristic** (a terminal command changed it, correlated only by the execution time window - explicitly labeled, never presented as confirmed) vs **external** (not attributed to the agent);
  - create / modify / delete / rename support (rename detected by a content-match heuristic, clearly labeled).
- **Timeline** - chronology of factual agent actions: file reads/searches, edits, terminal commands, builds, test runs, MCP calls, sub-agent delegation, errors and retries. Filters by type, status and file. Tool logs are collapsible. Agent claims of success are never presented as confirmed results - only real tool events and execution data.
- **Performance** - passive monitoring:
  - per-request raw metrics (TTFT, durations, input/output/reasoning/cached tokens, cost) kept without aggregation - for analyzing slow OpenCode/NIM setups;
  - tool call counts, durations, success/error rates, slowest tools;
  - time distribution (generation / waiting / tools / retries / idle) computed with interval unions over overlapping operations;
  - graphs: generation speed (tokens/s) and tokens per step (native `ui.chart`);
  - session comparison: compare up to 3 sessions (including those restored after a restart) by TTFT, speed, tokens, tools, changes and cost;
  - measured values are clearly separated from computed estimates and unavailable data (N/A with methodology).

## Passive and safe

The plugin is a pure observer:

- never modifies the observed project or interferes with tool execution;
- makes no LLM requests and changes no request parameters;
- uses no network and collects no telemetry - all computation is local;
- excludes secrets and confidential files from stored history (redaction of tokens/keys happens before anything is written);
- history can be disabled and cleared by the user.

The only privileged capability requested is `server-rpc` (calling its own server-side RPC inside the localhost OpenCode server).

## Requirements

- OpenCode **2.6.6+** (verified on 2.6.6), OpenCode Desktop (Rune), Windows 11 (the GUI API is cross-platform; verification was Windows-only).
- GUI plugin contract **1.22**.

## Installation (local directory)

The package has a server part (event collector + RPC) and a GUI part (the panel). On OpenCode 2.6.6 the GUI part must be configured as a separate folder entry - see [Known limitations](#known-limitations).

Add both entries to your project's `opencode.json` (or globally):

```jsonc
{
  "plugins": [
    "C:/path/to/opencode-live-review",
    "C:/path/to/opencode-live-review/gui"
  ]
}
```

OpenCode Desktop asks for confirmation on first load (it lists the requested capability: `server-rpc`). Approve it in Settings > Extensions > Plugins if needed.

One-shot test without touching configuration:

```powershell
& "$env:LOCALAPPDATA\Programs\ai.opencode.desktop\opencode-desktop.exe" --plugin-dir "C:\path\to\opencode-live-review\gui"
```

Note: `--plugin-dir` loads the GUI folder only; the server part still needs a configuration entry for data collection.

## Usage

- Toggle the panel: command palette -> "Live Review: показать/скрыть панель", or keybind `Mod+Shift+L`.
- The panel binds to the active session automatically; switch sessions to switch data.
- Live Diff tab: click a change to see its line diff; use Follow/Pause to control auto-switching; "Итог сессии" shows the accumulated per-file diff; the filter field narrows by path.
- Timeline tab: click an entry for details (command, cwd, exit code, files, output preview).
- Performance tab: "Запросы" lists raw per-request metrics; "Инструменты" lists tool calls; "Время" shows the time distribution.
- Panel controls: dock left/right, reset geometry, collapse, hide. Geometry persists between launches.

## Architecture (short)

- **Server part** (`src/server/`): subscribes to the OpenCode event stream (`session.tool.*`, `session.step.*`, `session.usage.updated`, `session.retry.scheduled`, `session.compaction.*`, `filesystem.changed`, ...), reads tool hooks for pre-execution file state, watches the workspace with `node:fs.watch` (the server's own `filesystem.changed` event only covers files open in Desktop tabs), computes diffs, aggregates metrics, persists history via `ctx.storage`, and serves a typed RPC.
- **RPC contract** (`src/rpc.ts`): `listSessions`, `snapshot`, `changes`, `clear`, `settings` + an `updated` event for live GUI refresh.
- **GUI part** (`gui/`): floating panel in the `window.overlay` slot, rendered with the native Rune widget system (`ui.diffView`, `ui.virtualList`, `ui.chart`, semantic theme tokens).

Details: [ARCHITECTURE.md](ARCHITECTURE.md) (local; not part of the public package).

## Development

```sh
npm test        # unit tests (node --test, Node 22+)
npx tsc --noEmit -p tsconfig.server.json
npx tsc --noEmit -p gui/tsconfig.json
```

Pure logic (diff engine, redaction, metrics, event collector) is covered by unit tests; integration is verified against a real OpenCode instance in a sandbox project.

## Known limitations

- **OpenCode 2.6.6 GUI export bug**: for a local package directory with `name`+`exports`, the host resolves parts via `Bun.resolveSync`, which does not resolve self-reference subpath exports with non-JS targets - `./gui-experimental: ./gui/plugin.toml` fails with "Cannot find package". Workaround (documented above): configure the `gui/` folder as a separate GUI-only entry. The npm-published single-package flow needs re-verification after an upstream fix.
- **Tool hooks are location-scoped**: tool names and pre-execution file snapshots are captured for tools running in the plugin's own location. For sessions in other locations, events still flow (the event stream is global), but tool names may be empty and first-observation diffs may lack a `before` state (clearly marked in the UI).
- **Intermediate states**: a file-system watcher can coalesce very rapid successive writes; the plugin marks records whose previous state was not captured. Tool-based edits are captured precisely (one record per tool call).
- **TUI** is not supported (out of scope).

## License

[MIT](LICENSE)