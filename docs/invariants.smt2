; Each push scopes a theorem. First check the assumptions have a model,
; then ask for a counterexample. The expected answers are sat, unsat.
(set-logic QF_LIA)
(set-option :timeout 15000)

; openView maps a raw-log snapshot to a view with up to two ordered cuts.
; A zero-width cut represents an absent marker. The virtual offsets of the
; cuts are a and c - (b - a), including when two markers touch.
(push)
(declare-const size Int)
(declare-const a Int)
(declare-const b Int)
(declare-const c Int)
(declare-const d Int)
(assert (<= 0 a b c d size))
(define-fun w1 () Int (- b a))
(define-fun w2 () Int (- d c))
(define-fun length () Int (- size w1 w2))
(define-fun physical ((v Int)) Int
  (+ v (ite (< v a) 0 w1) (ite (< v (- c w1)) 0 w2)))
(define-fun visible ((p Int)) Bool
  (and (<= 0 p) (< p size) (or (< p a) (>= p b)) (or (< p c) (>= p d))))
(define-fun virtual ((p Int)) Int
  (- p (ite (< p b) 0 w1) (ite (< p d) 0 w2)))
(declare-const v Int)
(declare-const p Int)
(echo "Marker removal preserves the order and identity of every visible byte")
(check-sat)
(assert (not (and
  (<= 0 a (- c w1) length size)
  (=> (and (<= 0 v) (< v length))
      (and (visible (physical v)) (= (virtual (physical v)) v)))
  (=> (visible p)
      (and (<= 0 (virtual p)) (< (virtual p) length) (= (physical (virtual p)) p)))
  (=> (and (<= 0 v) (< (+ v 1) length)) (< (physical v) (physical (+ v 1)))))))
(check-sat)
(pop)

; A member starting at i * B contains up to B uncompressed bytes. The
; empty-read branch returns before indexing. Include a short last member.
(push)
(define-fun B () Int 65536)
(define-fun ceilBlock ((x Int)) Int (div (+ x (- B 1)) B))
(declare-const size Int)
(declare-const start Int)
(declare-const end Int)
(declare-const i Int)
(assert (and (<= 0 start) (< start end) (<= end size) (>= i 0)))
(define-fun first () Int (div start B))
(define-fun after () Int (ceilBlock end))
(define-fun base () Int (* B first))
(define-fun limit () Int (ite (< size (* B after)) size (* B after)))
(define-fun intersects () Bool (and (< (* i B) end) (< start (* (+ i 1) B))))
(echo "Index lookup selects exactly the intersecting gzip members")
(check-sat)
(assert (not (and
  (= (and (<= first i) (< i after)) intersects)
  (<= 0 first) (< first after) (<= after (ceilBlock size))
  (<= base start end limit size)
  (< (- start base) B) (< (- limit end) B)
  (=> (<= (- end start) B) (<= (- after first) 2)))))
(check-sat)
(pop)

; A read stream may yield short chunks. The writer flushes all whole
; members and retains just the suffix for the next chunk.
(push)
(declare-const prior Int)
(declare-const carry Int)
(declare-const chunk Int)
(assert (and (>= prior 0) (<= 0 carry 65535) (>= chunk 0)))
(define-fun full () Int (div (+ carry chunk) 65536))
(define-fun rest () Int (- (+ carry chunk) (* full 65536)))
(echo "Chunking preserves length and leaves less than a member in carry")
(check-sat)
(assert (not (and (<= 0 rest 65535)
  (= (+ (* prior 65536) carry chunk) (+ (* (+ prior full) 65536) rest)))))
(check-sat)
(pop)

; Node's UTF-8 replacement decoder exposes one UTF-16 unit for an
; incomplete suffix. Extending it either consumes a continuation, or
; finishes the replacement and starts the next scalar. Completing a
; four-byte scalar produces a surrogate pair. A new lead alone, ASCII
; or a malformed single byte all contribute one unit.
(push)
(declare-const n Int)
(declare-const stable Int)
(declare-const pending Bool)
(declare-const continues Bool)
(declare-const pair Bool)
(assert (and (<= 0 stable n) (=> pending (< stable n))
             (=> continues pending) (=> pair continues)))
(define-fun old () Int (+ stable (ite pending 1 0)))
(define-fun new () Int
  (+ stable (ite (and pending (not continues)) 1 0) (ite pair 2 1)))
(echo "One more raw byte never decreases decoded prefix length")
(check-sat)
(assert (not (and (<= old new (+ old 1)) (<= new (+ n 1)))))
(check-sat)
(pop)

; rawOffset takes a cut between decoded characters. best is the last
; prefix with at most units UTF-16 units. Monotonicity gives the decision
; at mid. The lower bound starts at units since units bytes decode to at
; most units code units. Integer interval width is the termination measure.
(push)
(declare-const n Int)
(declare-const units Int)
(declare-const best Int)
(declare-const lo Int)
(declare-const hi Int)
(declare-const decodedMid Int)
(assert (<= 0 units lo best hi n))
(define-fun mid () Int (div (+ lo hi 1) 2))
(assert (and (<= 0 decodedMid mid) (= (<= decodedMid units) (<= mid best))))
(define-fun nextLo () Int (ite (<= decodedMid units) mid lo))
(define-fun nextHi () Int (ite (<= decodedMid units) hi (- mid 1)))
(echo "Raw-offset search retains the boundary and strictly reduces an open interval")
(check-sat)
(assert (not (and
  (=> (< lo hi) (and (<= lo nextLo best nextHi hi)
                     (< (- nextHi nextLo) (- hi lo))))
  (=> (= lo hi) (= lo best)))))
(check-sat)
(pop)

; In a snapshot the reader either starts at the cursor or retrieves a
; suffix. rawCut counts bytes in that window before returned text. The
; read includes a consumed final LF, even if it is absent from the text.
(push)
(declare-const old Int)
(declare-const start Int)
(declare-const bytes Int)
(declare-const rawCut Int)
(declare-const size Int)
(declare-const secondSize Int)
(declare-const secondUsed Int)
(assert (and (<= 0 old start) (<= 0 rawCut bytes)
             (<= (+ start bytes) size secondSize)
             (<= 0 secondUsed (- secondSize (+ start bytes)))))
(define-fun skipped () Int (+ (- start old) rawCut))
(define-fun used () Int (- bytes rawCut))
(define-fun next () Int (+ start bytes))
(define-fun unread () Int (- size next))
(define-fun secondEnd () Int (+ next secondUsed))
(echo "Raw bytes are conserved across skips, consumed pages and appends")
(check-sat)
(assert (not (and
  (= (- size old) (+ skipped used unread))
  (= (= skipped 0) (and (= start old) (= rawCut 0)))
  (<= old (+ old skipped) next size)
  (= next (+ old skipped used))
  (<= next secondEnd secondSize)
  (= (- secondSize old) (+ skipped used secondUsed (- secondSize secondEnd))))))
(check-sat)
(pop)

; A decoded cap can land inside one multi-byte character. Trimming
; continuation bytes of a valid re-encoding backs up by at most three.
(push)
(declare-const cap Int)
(declare-const boundary Int)
(declare-const width Int)
(assert (and (>= cap 4) (<= 1 width 4) (<= boundary cap) (< cap (+ boundary width))))
(echo "A byte-limited first line still consumes a whole character")
(check-sat)
(assert (not (and (> boundary 0) (<= 0 (- cap boundary) 3))))
(check-sat)
(pop)

; One watch may need to recheck a trailing LF. If the marker removed
; it, the recheck costs zero. Each scan receives a positive budget.
(push)
(declare-const remaining Int)
(declare-const available Int)
(declare-const lf Int)
(assert (and (<= 1 remaining 262144) (>= available 0) (<= 0 lf 1)))
(define-fun budget () Int (ite (< remaining 65536) remaining 65536))
(define-fun room () Int (- budget lf))
(define-fun charged () Int (+ lf (ite (< available room) available room)))
(echo "LF resolution plus a scan cannot exceed either watch or tick budgets")
(check-sat)
(assert (not (and (<= 0 charged 65536) (<= 0 (- remaining charged) remaining)
                  (=> (> available 0) (> charged 0)))))
(check-sat)
(pop)

; Under a fixed nonempty watch list the first slot rotates by one at
; each tick, even if a noisy producer consumes a whole allocation.
(push)
(declare-const count Int)
(declare-const start Int)
(declare-const target Int)
(assert (and (<= 1 count 16) (<= 0 start) (< start count)
             (<= 0 target) (< target count)))
(define-fun distance ((index Int)) Int
  (ite (<= index target) (- target index) (+ count (- target index))))
(define-fun next () Int (ite (= (+ start 1) count) 0 (+ start 1)))
(echo "Every active watch reaches the first scan slot in at most one rotation")
(check-sat)
(assert (not (and (<= 0 (distance start)) (< (distance start) count)
  (= (= (distance start) 0) (= start target))
  (=> (distinct start target) (= (distance next) (- (distance start) 1))))))
(check-sat)
(pop)

; enqueue first rejects records over 31744 bytes. After a push the
; newest record remains last. Every other record has positive size.
; Eviction decreases length, preserves the count and cannot remove the
; newest record since it fits alone. A stable queue satisfies both caps.
(push)
(declare-const lines Int)
(declare-const bytes Int)
(declare-const newest Int)
(declare-const oldest Int)
(declare-const dropped Int)
(declare-const emitted Int)
(assert (and (<= 1 lines 33) (<= 1 newest 31744) (<= newest bytes 64512)
             (>= dropped 0) (>= emitted 0)
             (ite (= lines 1) (= bytes newest) (<= 1 oldest (- bytes newest)))))
(define-fun evict () Bool (or (> lines 32) (> bytes 32768)))
(define-fun n () Int (ite evict (- lines 1) lines))
(define-fun b () Int (ite evict (- bytes oldest) bytes))
(define-fun d () Int (ite evict (+ dropped 1) dropped))
(echo "Pending queue eviction terminates and accounts for each discarded line")
(check-sat)
(assert (not (and
  (= (+ emitted lines dropped) (+ emitted n d))
  (<= newest b bytes)
  (=> evict (and (<= 1 n) (< n lines) (< b bytes)))
  (=> (not evict) (and (<= n 32) (<= b 32768))))))
(check-sat)
(pop)

; buildBatch charges the header, reserves 100 bytes for the sequence
; trailer, then charges each encoded line and one separator. Task IDs
; and counters fit in 16 decimal digits each (JS safe integers).
(push)
(declare-const header Int)
(declare-const trailer Int)
(declare-const first Int)
(declare-const records Int)
(declare-const bytes Int)
(assert (and (<= 0 header 256) (<= 0 trailer 100)
             (<= 1 first 31744) (<= 0 records 32) (>= bytes 0)
             (<= (+ header 100 bytes records) 32768)))
(echo "An eligible record fits an empty batch and the resulting message stays bounded")
(check-sat)
(assert (not (and (<= (+ header 100 first 1) 32768)
                  (<= (+ header trailer bytes (ite (> records 0) (- records 1) 0)) 32768))))
(check-sat)
(pop)

; One slot, with a strictly fresh generation for each batch. Generations
; abstract unique tokens. Take a context observation or local discard,
; settlement and then a possible pump step. A snapshot identifies the
; batch accepted before agent_end, even if new output arrived meanwhile.
(push)
(declare-const pending Bool)
(declare-const sent Bool)
(declare-const generation Int)
(declare-const snapshot Int)
(declare-const observed Bool)
(declare-const discard Bool)
(declare-const paused Bool)
(declare-const work Bool)
(declare-const sendOK Bool)
(assert (and (>= generation 1) (<= 0 snapshot generation) (=> sent pending)))
(define-fun old () Bool (and pending (not observed) (or sent (not discard))))
(define-fun keepSent () Bool (and old sent (distinct generation snapshot)))
(define-fun fresh () Bool (and (not old) work (not paused)))
(define-fun id () Int (ite fresh (+ generation 1) generation))
(define-fun accept () Bool
  (and (or old fresh) (not keepSent) (not paused) sendOK))
(define-fun slots () Int (+ (ite old 1 0) (ite fresh 1 0)))
(define-fun queued () Int (+ (ite keepSent 1 0) (ite accept 1 0)))
(echo "Observation, queue clearing and retries preserve one outstanding steering batch")
(check-sat)
(assert (not (and
  (<= 0 queued slots 1)
  (=> (or paused (not sendOK)) (not accept))
  (=> (and observed accept) (> id generation))
  (=> (and sent accept (= id generation)) (= snapshot generation))
  (=> (and sent (not observed) (= snapshot generation) (not paused) sendOK)
      (and accept (= id generation))))))
(check-sat)
(pop)

; Track one held task at run boundaries. "normal" requires an assistant
; message, no abort, and no final error. A stuck kill contributes no
; success witness. A successful nested call is witnessed by its enclosing
; result even if the outer script returned an error.
(push)
(declare-const ready Bool)
(declare-const seen Bool)
(declare-const terminal Bool)
(declare-const success Bool)
(declare-const topResult Bool)
(declare-const modelReply Bool)
(declare-const failed Bool)
(declare-const ended Bool)
(declare-const hostOK Bool)
(declare-const retryRequested Bool)
(assert (and (=> ready seen) (=> seen ended) (=> success ended) (=> terminal ended)))
(define-fun candidate () Bool (or terminal (and success topResult)))
(define-fun nextSeen () Bool (or seen candidate))
(define-fun nextReady () Bool
  (or ready (and ended candidate modelReply (not failed) hostOK)))
(define-fun retry () Bool (and retryRequested (not nextSeen) (not failed)))
(echo "Hold readiness is monotone and requires successful observation in a normal run")
(check-sat)
(assert (not (and
  (=> ready nextReady) (=> nextReady (and ended nextSeen))
  (=> (and nextReady (not ready)) (and candidate modelReply (not failed)))
  (=> (and (not terminal) (not success)) (= nextReady ready))
  (=> (and success topResult modelReply (not failed) hostOK) nextReady)
  (=> (or seen candidate failed) (not retry)))))
(check-sat)
(pop)

; Per stop attempt, phase 0 is idle, 1 awaits TERM, 2 awaits KILL and
; 3 is settled. Another request during phase 1 or 2 joins the attempt.
; A later retry of a stuck group starts a new attempt. "retire" includes
; observing an empty group or assigning this PID to a later launch.
(push)
(declare-const phase Int)
(declare-const terms Int)
(declare-const kills Int)
(declare-const empty Bool)
(declare-const retire Bool)
(declare-const request Bool)
(declare-const immediate Bool)
(declare-const expired Bool)
(define-fun valid ((p Int) (t Int) (k Int)) Bool
  (and (<= 0 p 3) (<= 0 t 1) (<= 0 k 1)
       (=> (= p 0) (and (= t 0) (= k 0)))
       (=> (= p 1) (and (= t 1) (= k 0)))
       (=> (= p 2) (= k 1))))
(assert (valid phase terms kills))
(define-fun retired () Bool (or empty retire))
(define-fun start () Bool (and (= phase 0) request))
(define-fun term () Bool (and (not retired) start (not immediate)))
(define-fun kill () Bool
  (and (not retired) (or (and start immediate) (and (= phase 1) expired))))
(define-fun next () Int
  (ite (or retired (and (= phase 2) expired)) 3 (ite term 1 (ite kill 2 phase))))
(define-fun t () Int (+ terms (ite term 1 0)))
(define-fun k () Int (+ kills (ite kill 1 0)))
(echo "One stop attempt cannot signal a retired launch or send either signal twice")
(check-sat)
(assert (not (and
  (valid 0 0 0) (valid next t k)
  (=> (or empty retire) (and (= next 3) (= terms t) (= kills k)))
  (=> (and (> phase 0) (not expired)) (and (= terms t) (= kills k)))
  (=> (and start immediate (not retired)) (and (= t 0) (= k 1))))))
(check-sat)
(pop)

; Each render context starts without a timer. Repeated draws reuse the
; same timer. An interval callback observes either a running task with
; the same identity or the first terminal/removal edge. Model even a
; stale timer callback after clearInterval (Node 22's mock timers).
(push)
(declare-const installed Bool)
(declare-const ended Bool)
(declare-const count Int)
(declare-const sameRunningTask Bool)
(declare-const render Bool)
(declare-const tick Bool)
(define-fun valid ((timer Bool) (done Bool) (n Int)) Bool
  (and (=> done timer) (= n (ite done 1 0))))
(assert (valid installed ended count))
(define-fun timer () Bool (or installed (and render sameRunningTask)))
(define-fun fire () Bool (and tick timer (not ended) (not sameRunningTask)))
(define-fun nextCount () Int (+ count (ite fire 1 0)))
(echo "Repeated draws and ticks cause at most one row invalidation per render context")
(check-sat)
(assert (not (and
 (valid false false 0)
 (valid timer (or ended fire) nextCount)
 (<= 0 count nextCount 1)
 (=> sameRunningTask (= count nextCount))
 (=> (and tick installed (not sameRunningTask)) (= nextCount 1)))))
(check-sat)
(pop)

; Fix any other allocated ID. Releasing an unused foreground reservation
; can only rewind the newest slot. The next reservation skips zero or
; more existing .log/.log.gz names before allocating a free number.
(push)
(declare-const next Int)
(declare-const other Int)
(declare-const unused Int)
(declare-const skipped Int)
(assert (and (<= 1 other) (< other next) (<= 1 unused) (< unused next)
             (distinct other unused) (>= skipped 0)))
(define-fun after () Int (ite (= unused (- next 1)) (- next 1) next))
(define-fun allocated () Int (+ after skipped))
(echo "Returning a foreground reservation cannot reuse another allocated task ID")
(check-sat)
(assert (not (and (< other after) (< other allocated) (>= (+ allocated 1) next))))
(check-sat)
(pop)

; Reads and lists commit the same state as the poller.
; 0 = running, 1 = exited, 2 = exit unknown, 3 = killed.
; A marker arriving during a limit stop takes priority over its signal.
(push)
(declare-const state Int)
(declare-const marker Bool)
(declare-const stop Bool)
(declare-const limit Bool)
(declare-const gone Bool)
(assert (and (<= 0 state 3) (=> limit stop)))
(define-fun resolve ((was Int)) Int
  (ite (distinct was 0) was
       (ite (and marker (or (not stop) limit)) 1 (ite gone 2 (ite stop 3 0)))))
(define-fun stored () Int (resolve state))
(define-fun shown () Int stored)
(echo "Settlement is idempotent and a late marker never rewrites a recorded outcome")
(check-sat)
(assert (not (and (<= 0 stored 3) (= (resolve stored) stored)
  (=> (distinct state 0) (= shown state))
  (=> (and (= state 0) marker (not stop)) (= stored 1))
  (=> (and (= state 0) limit marker) (= shown 1))
  (=> (and (= state 0) stop (not marker) (not gone)) (= shown 3))
  (=> (and (= state 0) (not marker) gone) (= shown 2)))))
(check-sat)
(pop)

; Ordinary terminal delivery. A throwing send has not been accepted.
; Agent-requested kills suppress this notification. If a kill throws,
; the pre-attempt notification status is restored. Separate recovery of
; an accepted but unseen steer uses the original token.
(push)
(declare-const delivered Int)
(declare-const notified Bool)
(declare-const agentKill Bool)
(declare-const killFailed Bool)
(declare-const ended Bool)
(declare-const accepted Bool)
(assert (and (<= 0 delivered 1) (=> (= delivered 1) notified)))
(define-fun suppress () Bool (and agentKill (not killFailed)))
(define-fun attempted () Bool (and ended (not notified) (not suppress)))
(define-fun success () Bool (and attempted accepted))
(define-fun count () Int (+ delivered (ite success 1 0)))
(define-fun flag () Bool (or notified suppress success))
(echo "Initial completion is accepted at most once and a failed send remains retryable")
(check-sat)
(assert (not (and
  (<= delivered count 1) (=> (= count 1) flag)
  (=> (and attempted (not accepted)) (not flag))
  (=> (and agentKill killFailed (not notified) (not success)) (not flag))
  (=> suppress (and flag (not attempted))))))
(check-sat)
(pop)

; A reader that has never seen a complete marker can be partway into
; its prefix. After discovery the view excludes all of it. Reconcile
; that reader once, independently of the other readers, then allow its
; cursor to advance into child output without ever reading a byte twice.
(push)
(declare-const before Int)
(declare-const fragment Int)
(declare-const prior Int)
(declare-const child Int)
(declare-const used Int)
(assert (and (>= before 0) (>= fragment 0) (>= child 0)
             (<= 0 prior (+ before fragment))))
(define-fun size () Int (+ before child))
(define-fun resume ((cursor Int) (first Bool)) Int
  (ite first (ite (> cursor before) before cursor) (ite (> cursor size) size cursor)))
(define-fun start () Int (resume prior true))
(define-fun unreadPrefix () Int (ite (< prior before) (- before prior) 0))
(assert (<= 0 used (+ unreadPrefix child)))
(echo "A split marker preserves all unread prefix bytes and all later child bytes")
(check-sat)
(assert (not (and
  (<= 0 start prior) (<= start before)
  (= (- size start) (+ unreadPrefix child))
  (= (resume (+ start used) false) (+ start used)))))
(check-sat)
(pop)

; Partition a nonempty report into ordered parts. The sender stops at the
; first rejection. The accepted prefix can only contain a turn trigger
; if the whole report was accepted. Each accepted nonfinal part appends
; outside the steering queue. Its absence from a snapshot cannot rearm it.
(push)
(declare-const parts Int)
(declare-const prefix Int)
(declare-const i Int)
(declare-const j Int)
(declare-const beforeEnd Bool)
(declare-const seen Bool)
(declare-const paused Bool)
(assert (and (> parts 0) (<= 0 prefix parts) (<= 0 i) (< i parts) (<= 0 j) (< j parts)))
(define-fun wake ((k Int)) Bool (and (< k prefix) (= (+ k 1) parts)))
(define-fun retry () Bool
 (and (not paused) (not seen) (or (>= i prefix) (and beforeEnd (wake i)))))
(echo "A report has one final wake and recovery skips accepted append-only parts")
(check-sat)
(assert (not (and
 (= (wake (- parts 1)) (= prefix parts))
 (=> (and (wake i) (wake j)) (= i j))
 (=> (or paused seen (and (< i prefix) (< (+ i 1) parts))) (not retry))
 (=> (and (< i prefix) retry) (and beforeEnd (wake i)))
 (=> (and (>= i prefix) (not seen) (not paused)) retry))))
(check-sat)
(pop)

; A task arriving before the deadline joins the original window without
; moving that deadline. The split test reserves envelope bytes in each part.
(push)
(declare-const first Int)
(declare-const later Int)
(declare-const used Int)
(declare-const item Int)
(assert (and (<= 0 first later) (< later (+ first 250))
             (<= 512 used 32768) (<= 1 item (- 32768 512))))
(define-fun remaining () Int (- (+ first 250) later))
(define-fun bytes () Int (+ item (ite (<= (+ used item) 32768) used 512)))
(echo "Joining a completion window preserves its deadline and each part fits in 32 KiB")
(check-sat)
(assert (not (and (<= 1 remaining 250) (= (+ later remaining) (+ first 250))
                  (<= (+ item 512) bytes 32768))))
(check-sat)
(pop)

; An ordinary task with a pending unsent result. Of N active reservations,
; one returns, transferring its slot to a provisional claim only if complete.
; The other N-1 release independently. Any observed success retires delivery.
(push)
(declare-const n Int)
(declare-const others Int)
(declare-const collected Bool)
(declare-const success Bool)
(declare-const observed Bool)
(declare-const priorSeen Bool)
(declare-const paused Bool)
(assert (and (> n 0) (<= 0 others (- n 1))))
(define-fun claim () Int (ite collected 1 0))
(define-fun afterReturn () Int (- (+ n claim) 1))
(define-fun afterPeers () Int (- afterReturn others))
(define-fun remaining () Int (- afterPeers claim))
(define-fun seen () Bool (or priorSeen (and collected success observed)))
(define-fun eligible () Bool (and (= remaining 0) (not seen) (not paused)))
(echo "A wait transfers its reservation, suppressing delivery only on observed success")
(check-sat)
(assert (not (and (<= 0 remaining afterPeers afterReturn n)
 (=> collected (> afterPeers 0))
 (= eligible (and (= others (- n 1)) (not priorSeen) (not paused)
                  (or (not collected) (not success) (not observed))))
 (=> (or priorSeen (< others (- n 1))) (not eligible)))))
(check-sat)
(pop)

; The presentation partitions, without removing any tasks. A non-empty
; command filter shows all matching tasks. Only an unfiltered, compact
; listing hides old results. The widget counts every running job once.
(push)
(declare-const running Int)
(declare-const finished Int)
(declare-const expanded Bool)
(declare-const filtered Bool)
(assert (and (>= running 0) (>= finished 0)))
(define-fun compact () Bool (not (or expanded filtered)))
(define-fun recent () Int (ite (and compact (> finished 10)) 10 finished))
(define-fun hidden () Int (- finished recent))
(define-fun rows () Int (ite (> running 4) 4 running))
(define-fun overflow () Int (- running rows))
(echo "Compact history and widget account for all matching jobs")
(check-sat)
(assert (not (and
  (<= 0 hidden finished)
  (<= running (+ running recent) (+ running finished))
  (= (+ running recent hidden) (+ running finished))
  (= (> hidden 0) (and compact (> finished 10)))
  (=> compact (<= recent 10))
  (<= 0 rows 4)
  (>= overflow 0)
  (= (+ rows overflow) running)
  (= (> overflow 0) (> running 4)))))
(check-sat)
(pop)

; Snapshot with a shared cursor, including its marker-reconciliation bit.
; A shared reader starts after its predecessor has resolved. An independent
; reader uses only its request and the snapshot size, even if a marker just
; became visible. Selection includes all skipped and filtered bytes.
(push)
(declare-const size Int)
(declare-const cut Int)
(declare-const cursor Int)
(declare-const prior Bool)
(declare-const marked Bool)
(declare-const offset Int)
(declare-const positional Bool)
(declare-const success Bool)
(declare-const skipped Int)
(declare-const consumed Int)
(assert (and (<= 0 cut size) (>= cursor 0) (>= offset 0) (>= skipped 0) (>= consumed 0)))
(define-fun limit () Int (ite (and marked prior) cut size))
(define-fun start () Int
 (ite positional (ite (> offset size) size offset) (ite (> cursor limit) limit cursor)))
(define-fun next () Int (+ start skipped consumed))
(assert (<= next size))
(define-fun commit () Bool (and success (not positional)))
(define-fun after () Int (ite commit next cursor))
(define-fun reconcile () Bool (ite commit (not marked) prior))
(echo "Only a successful shared page commits its byte position and marker state")
(check-sat)
(assert (not (and
  (<= 0 start next size)
  (=> (and positional (<= offset size)) (= (- next offset) (+ skipped consumed)))
  (=> (and positional (>= offset size)) (and (= next size) (= skipped 0) (= consumed 0)))
  (=> (or positional (not success)) (and (= after cursor) (= reconcile prior)))
  (=> commit (and (= (- after start) (+ skipped consumed)) (= reconcile (not marked))))
  (=> (and commit (not (and prior marked)) (<= cursor size)) (>= after cursor))
  (=> (and commit marked prior (>= cursor cut)) (= after (+ cut skipped consumed))))))
(check-sat)
(pop)

; One foreground step has a fixed physical snapshot edge. Before marker
; discovery, overlap is the longest possible marker and also bounds the
; suffix which may have to wait until the next slice. A continued drain
; therefore strictly advances, with room to find every crossing marker.
(push)
(declare-const left Int)
(declare-const overlap Int)
(declare-const held Int)
(declare-const marker Int)
(declare-const length Int)
(assert (and (>= left 0) (<= 1 overlap 64) (<= 0 held overlap)
             (>= marker 0) (<= 1 length overlap)))
(define-fun budget () Int 131072)
(define-fun take () Int (ite (> left budget) budget left))
(define-fun scan () Int (ite (> left (+ budget overlap)) (+ budget overlap) left))
(define-fun delivered () Int (- take held))
(assert (<= held take))
(echo "A continued foreground drain advances with bounded output and sufficient marker lookahead")
(check-sat)
(assert (not (and
  (<= 0 delivered budget)
  (<= take scan (+ budget overlap))
  (=> (> left budget) (and (> delivered 0) (< (- left delivered) left)))
  (=> (and (< marker take) (<= (+ marker length) left)) (<= (+ marker length) scan))
  (= left (+ delivered held (- left take))))))
(check-sat)
(pop)
