# What the tests and proofs establish

Run `pnpm check` to exercise the extension. The property tests use fixed
fast-check seeds and report the failing seed, shrink path and smallest input
found. Run a single file with `node --test --test-reporter=spec test/delivery.test.ts`.
To replay an individual failure, put the reported `seed` and `path` in that
property's options. The spec reporter includes the underlying assertion on
Node 22.

For integration evidence, `node test/runtime-probe.mjs` runs a real Pi
session with a deterministic local response stream. This exercises actual
request context, nested codemode results and steering queues. The probe
runs separately from `pnpm check`; Node 24 CI runs selected scenarios.

With the Z3 command-line tool on PATH, run `node scripts/prove-invariants.mjs`
from the checkout. Z3 is optional for development. The extension and the
test suite run without it. The script runs [the model](invariants.smt2),
fails on a counterexample, an inconsistent premise, an unknown result or a
solver error, and prints the name of each successful check.

## Scope

The model covers integer arithmetic and transitions between observable
states. Each section checks first that its premises are satisfiable, then
that the premises together with the negation of the claim are unsatisfiable.
The integers range over all values permitted by the premises. In the code,
byte offsets, IDs and counters must fit in JavaScript safe integers. When a
constant or state transition changes, update the model and its tests together.

The proofs apply to the model. The tests check the TypeScript implementation,
including the boundary between the model and Node, zlib and Pi. For instance,
the model treats a send as accepted or rejected. It cannot tell whether Pi
delivered a message that another extension later removed. Behaviour tests
use a fake process port and clock. Generated scenarios that advance time
reset both between runs. Real process tests use
real time in [contract.test.ts](../test/contract.test.ts).

## Log and cursor rules

| Claim | Argument and implementation checks |
| --- | --- |
| A view removes exactly the exit and limit markers. | For disjoint ordered cuts the physical and virtual offset functions are inverses on kept bytes and preserve order. Empty cuts cover zero or one marker. [Gzip tests](../test/gzip.test.ts) generate both orders, adjacent cuts, empty spans and random ranges. |
| A nonempty read inflates exactly the intersecting gzip members. | Floor the first byte's block and round the exclusive end up. The proof bounds both ends, handles the short final member and limits a page of at most 64 KiB to two members per contiguous physical range. The writer's quotient and remainder preserve length over arbitrary chunking. The gzip tests check physical reads, empty files, standard gzip decoding, failure and reload. |
| A decoded cut maps to the original bytes. | UTF-8 replacement decoding cannot decrease the length of a prefix in UTF-16 units when a byte is appended. An incomplete suffix counts as one unit until completed or replaced. For a cut between characters the binary search preserves the last admissible boundary and strictly shrinks its interval. The byte-cap proof bounds the trim at a valid UTF-8 boundary. [Pagination tests](../test/pagination.test.ts) compare decoded pages with the producer's actual bytes. |
| Output pages account for every unread byte. | In one snapshot, skipped bytes plus consumed bytes plus remaining bytes equal the initial unread span. A consumed LF counts even when the display omits it. Filtering happens after selection. This telescopes over appended data. A running partial line may make no progress. The [output tests](../test/output.test.ts) cover this exception and the oversized-line rule. |
| A shared read can recover from a split marker. | A reader that reached part of the marker resumes at the cut exactly once. A reader still before the marker stays where it was. [Framing tests](../test/framing.test.ts) split the marker at every byte and check reads before and after compression. [Foreground tests](../test/foreground.test.ts) cover promotion at the ambiguous LF. |
| Only a successful shared read commits the cursor. | The queue orders reads of one cursor, including its marker state. An explicit offset addresses the current snapshot. [Position tests](../test/position.test.ts) interleave reads, cancellations and compression. [Contract tests](../test/contract.test.ts) interrupt a slow worker and check that the same page is still available. |
| Each foreground step has a bounded slice and makes progress when more remains. | A step takes at most 128 KiB, scans ahead by one marker and may hold a possible prefix at the live edge. Even the largest such prefix is under 64 bytes. [Burst tests](../test/bursts.test.ts) check chunk boundaries, late writes, promotion, cancellation and split UTF-8. |
| Browsing a log leaves all consumer positions unchanged. | The viewer uses the same page selection as explicit offsets. Backward search yields after each page and checks the neighbour for a match across an oversized line. [Viewer tests](../test/viewer.test.ts) compare page walks with full line arrays, including indexed gzip, and exercise resize, follow and cancellation. |

An emitted LF event describes its snapshot. For example, `abc` followed by a
lone LF is indistinguishable from the first four bytes of `abc` followed by
an exit marker. Immediate delivery can report an end offset of 4, then the
completed marker makes the next visible byte offset 3. The reader corrects
its shared cursor. Already-delivered payloads stay immutable. Consumers order events
by sequence number. An explicit byte offset has no history, so it addresses
the current snapshot even when a newline has since disappeared. The log is
assumed append-only apart from these known
cuts. An externally truncated log can invalidate a cursor.

## Task and delivery rules

| Claim | Argument and implementation checks |
| --- | --- |
| Sessions cannot read, promote, stop or notify one another’s tasks. | All callbacks capture a registry for an exact session ID. A replacement launch retires a reused PID across sessions, even during shutdown. [Execution tests](../test/execution.test.ts) cover concurrent sessions, cancellation and split ANSI sequences. The runtime probe uses two live Pi sessions. |
| A released ID cannot collide with an allocated one. | Only the newest unused slot can be returned. Existing files cause further skips. [Foreground tests](../test/foreground.test.ts) cover concurrent calls and promotion. [Log tests](../test/logs.test.ts) cover existing plain and compressed files. |
| An ended task keeps its outcome. | The settlement model gives a concurrent exit marker priority over a log-limit stop. A normal stop records its reason. An early marker seen while listing or reading commits the same result as the poller. A stop already in progress owns settlement. [Poller](../test/poller.test.ts) and [kill](../test/kill.test.ts) tests cover missing logs, unreadable logs, deadlines and result fields. |
| One stop attempt sends at most one TERM and one KILL. | Idle, waiting for TERM, waiting for KILL and settled phases preserve the signal-count bounds. A second request joins. Retirement is permanent for that launch. [Group tests](../test/groups.test.ts) vary overlapping requests, reuse, grace periods, leftovers, reload and shutdown. A stuck group allows another attempt. |
| Compact history preserves every ID. | A view partitions the full registry into visible and hidden tasks. A filter scans all commands. The widget accounts for every running job with four previews and an overflow count. [Visibility tests](../test/visibility.test.ts) generate finish orders, exercise 1,000 actual fake-port exits, and check widget timing, reload, fallbacks and untouched cursors. |
| A row invalidates once after the task ends or leaves the registry. | Pi clears the partial foreground timer on promotion. One task timer per render context and a latched end flag give at most one invalidation, even with a stale tick. The first tick seeing the end invalidates the row. [Render tests](../test/render.test.ts) vary time and repeated draws. |
| The scanner is bounded and fair for a fixed set of active watches. | Rechecking an ambiguous LF spends part of the same tick budget. A 250 ms watch tick starts with 32 KiB of new output (marker discovery reads separately through that slice plus lookahead), and a newly started watch primes one immediate 32 KiB scan; the 2 s poller adds no scan budget. The distance to the first slot decreases on every rotation, so each active watch gets a turn within 16 ticks and four ticks keep 128 KiB per second. [Watch tests](../test/watch.test.ts) exercise noisy producers. |
| Queues account for discarded lines. | Each eviction reduces the count, preserves the newest admissible record and increments the loss counter. Header and sequence text fit the 1 KiB reserve for a single record. The [framing tests](../test/framing.test.ts) measure encoded JSON, including escapes and separators. |
| At most one output batch awaits observation per session. | A send, retry or discard preserves the one-slot invariant. Only matching pre-end tokens can be rearmed. Observation frees the slot even on abort. A paused run makes no new output sends. [Recovery tests](../test/recovery.test.ts) cover a send that throws and settlement after Escape. |
| A batch triggers one turn. | The first exit fixes the deadline. An item includes the encoded identity, text and separators. The proof assumes an individually admissible item and 512 bytes for the envelope. [Completion tests](../test/completion.test.ts) check actual JSON sizes, escaped data and partial failures. The runtime probe verifies model requests for eight and 32 jobs, idle and busy. |
| Observation is per task. | Marking a completion before sending prevents duplicate initial acceptance. A rejection restores the affected flags. A pre-end steer may retry unseen tokens. Appended parts stay in the transcript. A held task retains its exact payload. The model assumes a throwing send was rejected. [Delivery tests](../test/delivery.test.ts) exhaust 288 two-run traces and generate longer sequences with reloads, failures and late aborts. |
| Overlapping waits cannot lose a pending ordinary exit. | Each waiter reserves once and releases once. An observed success retires the pending result. In its absence the last release restores eligibility, subject to pause. Held jobs bypass this mechanism. [Wait tests](../test/wait.test.ts) vary overlap, partial success, interruption, reload and shutdown. The runtime probe verifies that the top-level codemode result is the witness. |
| A hold becomes ready only after an observed terminal result and a normal run end. | Seen and ready are monotone. An aborted observation suppresses replay but needs a later normal observation to commit. A successful nested kill counts through its top-level result. A stuck kill alone supplies no witness. [Hold tests](../test/holds.test.ts) cover exact-session ownership, atomic reservation, refund and shutdown. |

The model assumes unique notification tokens, a cooperative completion host,
ordered Pi lifecycle events and a consistent process port. It does not model
the OS scheduler, file permissions, filesystem races, shell grammar, gzip
internals or the terminal renderer. In particular, a PID can be reused by
an unrelated process between two probes without a known-empty observation.
[Lifetime tests](../test/lifetime.test.ts) and the contract suite cover the
observable cases, including the detached crash watcher. Delivery after a
process restart and recovery of an externally rotated running log are outside
the extension's contract.

## Regression map

The table groups extension behaviour by the original change. Release
bookkeeping and wording-only changes stay in the changelog. The generated
cases supplement the focused examples.

| Change | Reproduction or rule | Checks under `test/` |
| --- | --- | --- |
| `0839453`, `8099e22`, `c4ffe6e` | Session shutdown, leftovers, marker visibility, limit checks, streaming compression, owner-aware cleanup and control stripping | `groups`, `history`, `gzip`, `framing`, `sanitize`, `contract` |
| #1 | A self-signalled command produces no wrapper job notice. The wrapper gets 200 ms to disappear before leftover cleanup. Async file tests wait for the observed result. | `contract`, `groups`, `history`, `logs` |
| #5, #9 | Unknown task errors name the listing tool. Completion text labels cuts and keeps the command on one line. | `history`, `background` |
| #11, #22, #27, #30, #41 | Background launches and deliberate promotions return a task ID without a synthetic exit code. Elapsed time alone cannot trigger promotion. | `history`, `foreground`, `shortcut`, `no-auto-background`, schema assertions in `harness.ts` |
| #13, #61, #64 | Compact history, command filtering, live previews, hint opt-out and session isolation | `visibility`, `kill`, `shortcut` |
| #29, #31, #33 | A running row stays still and refreshes on exit. Completion uses a steer and triggers an idle turn. | `render`, `history`, `delivery` |
| #41 | A cleared queue can recover unseen output and held completions. Ordinary completion recovery now uses the same observation boundary. A nested successful kill remains observable after an outer error. | `delivery`, `framing`, `holds`, `recovery` |
| #8, #14, #15, #45, #62 | The picker identifies input waits. The viewer wraps the command separately, leaves the cursor alone and returns to the list. | `history`, `kill` |
| #65, #66 | Two skipped bytes used to cancel the two extra UTF-8 bytes of a replacement character. A long partial line could also hide complete lines. Compressed pages preserve both data and positions. | `pagination`, `gzip` |
| #68 | A recycled PID could inherit an old cleanup exemption or receive an old escalation. Concurrent shutdown could double-signal and restart timers. | `groups`, `lifetime` |
| #69 | A 256 KiB window starting just after LF lost its first complete line. A second successful kill obscured an earlier result. | `framing`, `delivery` |
| #70 | Counting UTF-16 units could split an emoji. At offset zero, stripping leading continuation bytes lost invalid input. | `history` |
| #71 | Reading part of a marker could swallow the first child byte or combine marker text with child output. | `framing`, `foreground` |
