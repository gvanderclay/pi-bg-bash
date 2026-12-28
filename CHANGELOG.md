# Changelog

All notable changes to this package are recorded here, in the
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format. The package
follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.9.1] - 2026-12-28

### Fixed

- Promoted bash rows stop Pi's elapsed timer and redraw once at exit.
- Resume notifications when a transient Pi error is followed by a successful
  automatic retry. Preserve the pause after abort or exhausted retries.
- Drain clean foreground exits immediately instead of waiting through the
  child-output grace period. Updated the grace tests to leave a child alive.
  A deadline during child-output grace reports the known shell exit code.
  A readiness string ending in LF now matches even if the producer goes quiet.
- Supervise children left by finished commands. Enforce the log limit until
  the group empties and keep foreground children eligible for session cleanup.
  Report surviving groups in `/bg`, task text and structured `group_stuck`
  results. Updated the stuck-kill expectation in `kill.test.ts`.
- Keep conflicting archive paths intact and preserve the plain log on failure.
  Updated the gzip failure cases in `logs.test.ts` and `history.test.ts` to
  require preservation. Temporary file cleanup no longer masks tool results.
- Require Pi's tool reachability metadata before deferring to a tool named
  `codemode` or `tool_search`.

### Changed

- Bound marker scanning on watch ticks and yield between background exit scan
  slices. Track running jobs and pending deliveries separately from history.
- Label single completion tails as data, point truncated tails at offset zero
  and show watch losses in tool text. Updated message expectations in
  `background`, `foreground`, `output` and `sanitize` tests.

## [0.9.0] - 2026-12-28

### Changed

- Require Pi 1.12.0 or later and remove compatibility paths for older Pi and
  extension versions, including the pre-session-table registry migration and
  unindexed legacy gzip reads. Removed the corresponding legacy registry tests
  in `groups.test.ts` and legacy archive test in `gzip.test.ts`, and updated
  `runtime.mjs` and `runtime-probe.mjs` version checks.
- Follow Pi's shell settings through `BashToolOptions` and `ShellConfig`,
  including all command transports, and share session environment setup between
  background and foreground launches.
- Watch output now starts with an immediate scan and uses a 250 ms watch scanner
  with a 32 KiB budget instead of waiting for the 2 s poller.

### Fixed

- The `/bg` picker opens at the bottom of the screen again instead of
  the middle. Updated “enter shows the end of a task's output” in
  `kill.test.ts` for the overlay anchor.
- Strip private-prefix CSI reports and stream split escape sequences like Pi
  1.12's output pipeline.
- `bash_watch` reports stopped and absent watches without claiming output is
  still delivered automatically, and rejects stop filters in the right order.
- Session-start log cleanup logs and skips filesystem failures instead of
  failing the lifecycle hook.
- `bash_output` reports a missing log as `exit unknown` with an unavailable-log
  note instead of a raw filesystem error.
- Skip full-transcript observation work when no task or output batch is awaiting
  observation.

## [0.8.0] - 2026-12-13

### Added

- `bash_output` accepts a non-consuming byte `offset` and returns
  `next_offset` for every page. Updated “carries the read as data” and
  “reports a capped page as truncated” in `output.test.ts` for the new field.
- Browse the whole log in `/bg`. Use `/` to search, `n` for older matches
  and End to follow live output. The picker and viewer open over widgets
  so controls stay visible. Updated “enter shows the end of a task's output”
  in `kill.test.ts` for the overlay options.

- `PI_BG_BASH_WIDGET=1` shows up to four live task previews and an
  overflow count below the editor. `PI_BG_BASH_HINT=0` hides the shortcut
  reminder independently. Thanks to @sdougbrown for proposing the hint
  setting in [#61](https://github.com/gvanderclay/pi-bg-bash/pull/61).
- In `/bg`, press `a` to expand history or `/` to filter commands. The
  viewer shows watch status, deadline and log activity. Updated the
  enter, long-command and follow/scroll tests in `kill.test.ts` and
  “/bg task selection, wrapped command rows and view-only reads” in
  `history.test.ts` for the extra status row.

- `bash_wait` collects any or all of up to 32 jobs with a bounded timeout
  and steering interruption. Successfully collected ordinary results
  suppress pending wakes. Held jobs retain their own completion. Updated
  “declared tools” in `kill.test.ts` and “sets every annotation hint on each
  tool” in `background.test.ts` for this deferred tool.

### Changed

- Regex filters run off the main thread with a 250 ms match budget.
  A failed or cancelled filter leaves the shared read position unchanged.
  “plain and gzip give identical bytes, tails, filtered pages and cursors
  with an interior marker” in `pagination.test.ts` now awaits the worker.
- Foreground log reads yield between 128 KiB slices, including during
  promotion and the final drain after cancellation. If an exit marker
  finishes between slices, the reader keeps the first byte of child output.

- `bash_tasks` and `/bg` show all running and the ten most recently finished
  jobs. `hidden_count` reports the rest. `all: true` lists every task and
  hidden IDs stay valid. Updated “lists running and finished tasks”,
  “returns the killed task and the outcome as data” and “lists running
  tasks first” in `kill.test.ts` for the new ordering.

- Background and promotion guidance now distinguishes independent work,
  dependent waits and print/JSON sessions. Updated the promotion tests
  “returns the task id and the output so far” and “says the text never
  appeared when the user requests promotion before a match” in
  `foreground.test.ts`.

- Ordinary exits within 250 ms share a report and a single wake. The
  wrapper now prompts immediate settlement, with polling as a fallback.
  Held tasks still report individually. A cleared steer can recover
  unseen ordinary results. Cancellation and provider errors pause delivery
  until an intentional run. Updated the command-preview test in
  `background.test.ts`, the finished-group shutdown cases in
  `lifetime.test.ts` and “does not broaden unheld completion retries”
  in `recovery.test.ts` for batching and observation.
- Compression can proceed during delivery failures, with four archives
  active per session at most. Updated “does not gzip until the completion
  message has really been sent” in `logs.test.ts`. The 500 ms runaway
  test now times the stop separately from the report. The user-kill
  timing test in `kill.test.ts`, fifth-failed-read test in `poller.test.ts`
  and watch completion checks in `watch.test.ts` allow the new window.

- `bash_output` and `/bg` now decompress only the parts of a finished log
  needed for a page or tail. Logs remain ordinary `.log.gz` files. The
  in-memory index survives `/reload`.

### Fixed

- When Pi reports that saving temporary output failed, a promoted
  command still gives the model and codemode the live task log path.
  Ordinary foreground commands retain Pi's `full_output_error`.
- Foreground and background commands use Pi's effective `shellPath` and
  `shellCommandPrefix` once and keep the original command for display.
- Both launch paths reject invalid timeouts before spawning. Keyboard
  promotion now retains the original deadline, just like `waitFor`.
  Matching `waitFor` skips ANSI colors and titles split across reads.
- Cancellation before or during background launch refunds any provisional
  hold and stops an incomplete launch. A detached task stays independent.
- Concurrent Pi sessions have separate tasks, UI, foreground promotions
  and notifications. Reading, listing and killing share a terminal state
  and runtime even before the first poll.

- `/reload` restores the `bg: N` footer immediately when background tasks
  are still running.
- When the exit marker arrives in pieces, `bash_output` keeps the first byte
  a child writes after it and `bash_watch` discards any buffered marker
  fragment before reading the child's next line.
- The completion tail keeps replacement characters for invalid bytes at the
  beginning of a log. Command previews now count 200 Unicode code points
  without splitting a surrogate pair.
- A repeated successful `bash_kill` no longer prevents observation of an
  earlier successful result from releasing the task's hold.
- `bash_watch` keeps the first complete line when the last 256 KiB of a log
  start immediately after a newline. It still skips a partial first line.
- Retire each process group once it is seen empty or a later launch reuses
  its PID. An old task can no longer stop that replacement or exempt it from
  session cleanup. The log-limit test “records the pid as empty after a limit
  kill so it is never signalled again” now checks the per-launch record and
  verifies that shutdown leaves a reused PID alone.
- Session shutdown joins a stop already in progress and clears timers restarted
  by a pending launch. A failed `bash_kill` no longer silences a later exit.
- `bash_output` with `latest: true` counts skipped raw bytes correctly when
  invalid UTF-8 expands during decoding. It reports `truncated` even if the
  expansion hid the entire skip. A long unfinished line no longer hides
  preceding complete lines that fit on the page.

## [0.7.1] - 2026-12-05

### Changed

- `/bg`'s output view shows the task's id, state and runtime on one line
  and its command wrapped below, up to four rows, instead of one line cut
  at the terminal's width. The two output-view tests in
  `test/kill.test.ts` now expect the command row and one fewer log line.

## [0.7.0] - 2026-11-27

### Changed

- `bash_tasks` and `bash_kill` are deferred where reaching them keeps the
  prompt cache: with active `codemode`, or with `tool_search` on a model Pi
  adds tools to in place. Their declarations, about 1,500 characters, then
  leave every request; `task_id` names `bash_kill` and unknown-id errors
  name `bash_tasks`. Elsewhere they stay declared, and switching to a model
  that resends its tools declares them.

## [0.6.0] - 2026-11-02

### Changed

- Require Pi 1.5.0 or later and update development dependencies to 1.5.0.
- The `/bg` task picker now reports Pi as waiting for user input on terminals
  that support program status. The output viewer does not report a wait.

## [0.5.1] - 2026-11-01

### Changed

- Shorter model-facing bash tool declarations reduce context use without changing
  parameters, structured results, task states or lifecycle behavior.

## [0.5.0] - 2026-11-01

### Added

- Native `bash_watch` output subscriptions while background tasks keep running,
  including outside codemode-only scripts. Notifications have independent cursors,
  literal filters, bounded framing/backpressure and explicit loss counters.
- Optional `hold: true` on existing background `bash` launches, atomically before
  spawn, for compatible exact-session completion hosts. Terminal observation
  gates readiness, including successful nested codemode kills. Ordinary launches,
  completion text for unwatched tasks and session-exit cleanup keep their defaults.
  The bash schema test deliberately adds the optional hold parameter.

### Changed

- Ordinary foreground `bash` calls no longer automatically move to the background
  after 120 seconds, regardless of command spelling. They wait for exit and return
  normal output; explicit timeout and abort cancellation still apply. Task handles
  now require `background: true`, an opt-in `waitFor` match or the user's keyboard
  shortcut. `PI_BG_BASH_PROMOTE_MS` no longer has an effect. Tests that pinned
  automatic promotion deliberately change to cover waiting and manual promotion.

### Fixed

- Recover unseen output batches and held completion notifications after Escape,
  abort or clearing Pi's custom-steer queue, preserving tokens and bounded payloads.
  Recovery respects stopped/error runs; already-seen messages are not duplicated.
  Unheld completion delivery keeps its existing behavior.
- A successful nested `bash_kill` remains observable when its enclosing codemode
  script later throws. Stuck outcomes still do not release a completion hold,
  and terminal observation still requires a normal agent run end.

## [0.4.1] - 2026-10-19

### Fixed

- Pi's screen no longer flickers once a running background task's `bash`
  row has scrolled off screen. The row redrew every second to count the
  runtime, and Pi repaints the whole screen and scrollback whenever a line
  above the screen changes. The row now shows when the task started
  (`Running since 2:14:13 PM`) and redraws once, when the task ends. The
  test that pinned the per-second redraw changes with it.

## [0.4.0] - 2026-10-19

### Added

- A `bash` row that started a background task, or was moved to one, shows the
  task's runtime (`Running 1m 5s`, updated every second) and then how it
  ended, instead of Pi's `Took 0.0s`.

### Changed

- The result of a call that goes on as a task, and the `bash_output`
  description, now tell the model to end its turn rather than sleep or poll.
- A call moved to the background with `ctrl+shift+b` tells the model that
  the user did it on purpose and not to rerun the command or sleep in its
  place, instead of `Command still running after N s`.
- A task's completion message reaches a busy agent when its current turn
  ends (`deliverAs: "steer"`) instead of waiting until the agent stops
  (`followUp`). Before, every task that ended during a run arrived after the
  agent's final answer, one turn each, so that answer was no longer the last
  message. The tests that pin the delivery mode change with it.

## [0.3.0] - 2026-10-19

### Added

- `bash_output`, `bash_tasks` and `bash_kill` declare an output schema and
  return matching structured results, so a codemode script can poll and kill a
  task as objects instead of parsing text. The text the model reads is
  unchanged.
- All four tools set the `readOnlyHint`, `destructiveHint`, `idempotentHint`
  and `openWorldHint` annotations.

## [0.2.2] - 2026-10-19

### Fixed

- In codemode scripts, a `bash` call that leaves the command running as a task
  (`background: true`, `waitFor`, the 120 s move, `ctrl+shift+b`) resolves to
  the declared object, with the new optional `task_id`, instead of a string.
  `exit_code` is now optional in the tool's output schema: it is absent while
  the command runs.

## [0.2.1] - 2026-10-07

### Changed

- `/bg` lists running tasks first, then the most recently started. The `/bg`
  listing test in `test/kill.test.ts` now expects that order.
- `q` closes the `/bg` task list, as esc does.

## [0.2.0] - 2026-10-03

### Added

- `bash` takes `waitFor`, a text to wait for in a foreground command's output.
  When it appears the call returns the output so far and the command keeps
  running as a background task (even after `sleep`); an explicit `timeout` then
  becomes the task's deadline. A call that ends without the text says it never
  appeared. `test/background.test.ts` now expects `waitFor` among the
  parameters.
- `PI_BG_BASH_DEBUG=1` turns on a diagnostic log, `debug.log` in the state
  directory (`$XDG_STATE_HOME/pi-bg/`): one JSON object per line with the
  errors the extension otherwise swallows, and task start and exit, kills,
  promotions and deadlines. At session start it is rotated above 5 MiB into
  five gzipped generations. Without the variable nothing is written.

### Changed

- `/bg` in the terminal UI is a task list where enter shows the selected task's
  output (scrollable, following new output while at the bottom, without moving
  `bash_output`'s read position) and `x` kills the task after a confirmation
  that shows the command on one line; esc closes it. The list and the output
  refresh every second. A kill no longer happens
  on a plain pick, in RPC mode too: it asks first. The `/bg` tests in
  `test/kill.test.ts` and `test/lifetime.test.ts` are updated for the new keys
  and the confirmation.
- The completion message shows the command on one line (newlines as ` ⏎ `, cut
  to 200 characters), as `bash_tasks` and `/bg` do.
- `@earendil-works/pi-tui` is a new peer dependency, provided by Pi.

## [0.1.2] - 2026-10-02

### Changed

- The `bash` description says when to set `background: true` (a command
  expected to outlast a minute or two), drops the `until … sleep` example, and
  takes the 120 s promotion and `bash_kill`'s 3 s grace from the code. The
  "do not sleep or poll" line is now only in the description, not repeated in
  the start and promotion results. The tests in `test/background.test.ts` and
  `test/foreground.test.ts` that pinned the old wording are updated, as is the
  byte-capped tail test in `test/output.test.ts`, whose label now says it was cut.
- The completion message says when its output was cut to the last 20 lines or
  4 KiB, and names `bash_output <id>` for the rest.
- `bash_output` and `bash_kill` name `bash_tasks` when the task id is unknown.

## [0.1.1] - 2026-10-02

### Changed

- The `bash` description tells the model to wait for something to finish (a
  CI run, a deploy, a server coming up) with a command that blocks until it
  does, such as `gh run watch <run-id> --exit-status`, run with
  `background: true`, instead of `sleep N` followed by a check.

## [0.1.0] - 2026-10-02

The first public release. Before this repository the package lived in its
author's dotfiles; the changes below are against that copy.

### Added

- Published to npm as `pi-bg-bash`.
- MIT license and package metadata, including `engines` (Node 22.19 or later).
- CI on Node 22.19 and 24: lint, typecheck, tests, and a check of the
  published file list that also loads the packed bundle into Pi.

### Changed

- The sources moved to `src/`; the `pi` manifest loads `./src/index.ts`.

### Fixed

- On Linux, where `sh` is dash, a command that killed itself no longer adds
  dash's `Killed` job notice to its output.
- On Linux, `bash_kill` and `/bg` on a task that had just exited no longer
  count the exiting wrapper as a process the task left running.
- Two behaviour tests that waited a fixed number of fake-time ticks for real
  file I/O now wait for the I/O itself, so they pass on a loaded machine.

[Unreleased]: https://github.com/gvanderclay/pi-bg-bash/compare/v0.9.1...HEAD
[0.9.1]: https://github.com/gvanderclay/pi-bg-bash/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/gvanderclay/pi-bg-bash/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/gvanderclay/pi-bg-bash/compare/v0.7.1...v0.8.0
[0.7.1]: https://github.com/gvanderclay/pi-bg-bash/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/gvanderclay/pi-bg-bash/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/gvanderclay/pi-bg-bash/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/gvanderclay/pi-bg-bash/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/gvanderclay/pi-bg-bash/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/gvanderclay/pi-bg-bash/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/gvanderclay/pi-bg-bash/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/gvanderclay/pi-bg-bash/compare/v0.2.2...v0.3.0
[0.2.2]: https://github.com/gvanderclay/pi-bg-bash/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/gvanderclay/pi-bg-bash/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/gvanderclay/pi-bg-bash/compare/v0.1.2...v0.2.0
[0.1.2]: https://github.com/gvanderclay/pi-bg-bash/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/gvanderclay/pi-bg-bash/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/gvanderclay/pi-bg-bash/releases/tag/v0.1.0
