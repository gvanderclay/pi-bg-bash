# Contributing

Bug reports and pull requests are welcome. Report a security problem
privately, as [SECURITY.md](SECURITY.md) explains, not in an issue.

## Setup

Node 22.19 or later and pnpm, on macOS or Linux:

```sh
pnpm install
pnpm check   # lint, typecheck and tests, as CI runs them
```

The package has no runtime dependencies and no build step. The tests under
`test/` are not loaded by Pi and not published to npm. Run one test file with
`node --test test/kill.test.ts`. After changing `package.json` `files` or
adding a file under `src/`, run `node scripts/check-pack.mjs`: it checks the
file list `npm pack` would publish, then loads the packed bundle into Pi, so run
`pnpm install` first. To try a change in Pi, load your checkout:
`pi -e <path to this checkout>`.

## Tests

`pnpm test` runs two tiers. Fake time and real processes never meet in one
test file, and `--test-timeout` makes a call that never settles fail the run
instead of hanging it.

- **Behaviour tests** use `test/behaviour.ts` to install and restore the fake
  clock and process port. `test/agent.ts` adds the completion host and agent
  events for observation, recovery and overlapping wait tests.
  `test/visibility.test.ts` exercises the picker, live widget and hidden IDs.
  `test/viewer.test.ts` checks live scrolling and search, `test/position.test.ts`
  covers independent cursors and `test/bursts.test.ts` checks foreground
  output across multiple reads. Regex timeouts use the real clock in
  `test/contract.test.ts`. The extension
  runs over a scripted fake process table behind the process port, on
  `node:test` mock timers that start at the real now. The test decides when a
  task writes, exits (writing the marker with its nonce), traps SIGTERM, leaves a
  child or a zombie group, dies without a marker or survives SIGKILL. Logs are
  real files under a temporary `XDG_STATE_HOME`. `clock.settle(call)` ticks the
  clock until a call settles; no test awaits a timer-driven call without it.
- **Lifetime** (`lifetime`, behaviour tier): reload hand-over and the single
  poller, session-end kills (finished tasks, foreground in flight, pending
  spawn), the finished-task kill, and the pid-reuse guard.
- **Contract tests** (`contract`): the real port with short real `sh` commands
  on real time and no mock timers. The Pi-gone watch runs against a stand-in
  `sleep` as Pi's pid: a task dies when it is killed, a task stays alive past one
  watch period while Pi lives, and a child a finished command left behind dies
  with the GONE marker. Also covered: the watcher's default Pi pid and its exit
  once the group empties, a real session end, foreground parity with Pi's bash
  (including late output after the marker and a real promotion via
  `waitFor`), quoting and heredocs, Pi's shell and environment, the
  marker and nonce (grandchild, spoofed marker, marker across a read window), the
  group kill (child, `trap '' TERM`), the errno mapping (including the macOS
  zombie-only group, macOS only), spawn failures and exclusive log creation,
  and the log limit (a task printing past `PI_BG_BASH_LOG_LIMIT_BYTES` is
  killed with the `__PI_BG_LIMIT__` marker). `PI_BG_BASH_GRACE_MS` shortens the
  kill's grace period.

## Properties and invariants

Generated tests use seeded fast-check properties. Use `resetScenario` from
`test/behaviour.ts` between independent cases that advance mock time. For
the history of each regression, instructions to replay a shrunk failure, and
the optional Z3 model checks, see [invariants](docs/invariants.md).

Run `node test/runtime-probe.mjs` to exercise codemode, interruptible waits, steering and
completion holds in the installed Pi on real time. The probe uses deterministic
replies without network access or provider credentials. Node 24 CI runs the
subset selected in `.github/workflows/ci.yml`, including automatic retry recovery.
Development and CI use Pi 1.12.0. Pass an alternate `node_modules`
directory to exercise another Pi version.
The probe loads both the SDK and the extension against that installation.

## Completion benchmark

Run `node scripts/benchmark-completions.mjs` for three trials each with
eight mixed outcomes and 32 large failure tails. It measures first observed
exit to model request, checks the normalized request context and counts
actual requests in a local Pi session. The benchmark accepts the same
alternate installation path as the runtime probe.

## Execution and log benchmarks

Run `node scripts/benchmark-execution.mjs` to time cold and incremental
marker scans and the 128 KiB reads that drain a large foreground burst.
It also runs one and eight concurrent 4 MiB commands in a local Pi session,
checks the final output and reports throughput, sampled process memory
and event-loop delay. It accepts the same alternate installation path.

Run `node scripts/benchmark-logs.mjs` to compare successive `bash_output`
pages on plain logs and indexed gzip for 1, 16 and 96 MiB synthetic logs. It
checks each gzip page and cursor against the plain log and reports median page
time, gzip write time, compression ratio and archive size. Timing varies by
machine and stays out of CI. The tests check which blocks a read touches.

## Pull requests

Every change reaches `main` through a pull request, and CI must pass before it
merges. Pull requests are squashed, so the title becomes the commit message:
say what changes for someone using pi-bg-bash.

- Add a user-visible change under `## [Unreleased]` in `CHANGELOG.md`. Leave
  `version` alone; releases set it.
- The tests pin current behaviour. If your change makes one fail on purpose,
  update the test and say so in the pull request and in `CHANGELOG.md`.
- The README describes the behaviour in detail. A change to what the tools,
  `/bg`, the shortcut or the logs do updates it in the same pull request.
