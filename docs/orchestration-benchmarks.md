# Orchestration speed: findings, fixes, and benchmarks

Synara is a fork of T3 Code. After moving to Synara, delegating work felt less
smooth than it did in T3 Code, in two places: delegating to other computers, and
starting and steering agents. This page records what was wrong, what changed, and
how each change was measured. T3 Code is the baseline; the aim is to match it and
then improve on it.

Every number below is a median unless it says otherwise, and every change was run
through the same benchmark before and after.

## Results

Time from a delegated child finishing to its parent being told. Lower is better.
"Never" means the parent was not told at all.

| Scenario                                      | Before    | Iter 1 (10 s poll) | Iter 2 (long-poll) | Iter 3a (turn-end wake) | Iter 3b (live wake) |
| --------------------------------------------- | --------- | ------------------ | ------------------ | ----------------------- | ------------------- |
| 1 remote child, parent idle                   | never     | 7197 ms            | 476 ms             | n/a                     | n/a                 |
| 1 remote child, parent busy then idle        | never     | 5573 ms            | 740 ms             | n/a                     | n/a                 |
| 8 remote children, staggered                  | never     | 1398 ms            | 700 ms             | n/a                     | n/a                 |
| 1 local child, parent idle                    | 568 ms    | n/a                | n/a                | **169 ms**              | n/a                 |
| 8 local children, staggered                   | 598 ms    | n/a                | n/a                | **185 ms**              | n/a                 |
| 1 local child, parent still working           | 8099 ms   | n/a                | n/a                | n/a                     | **175 ms**          |

T3 Code is not measured yet. Running it through the same scenarios needs real
provider turns in an isolated home, which costs tokens. Until then the T3
column is empty on purpose: this page does not guess.

Raw results for every run are in [`benchmarks/orchestration/results`](../benchmarks/orchestration/results).

## What was wrong

| Finding                                                                                                                   | Effect                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| A chat started on another computer was never reported back to its creator. The completion table only tracked local chats. | The parent ended its turn and never learned the child had finished or what it found.                        |
| Local completions were found by a blind one-second poll.                                                                  | Up to a second of lag after every child, with no relation to when the child's turn actually ended.          |
| A creator with a running turn could only hear about results once that turn was idle.                                      | A parent working for a minute heard nothing about a child that finished in ten seconds.                     |
| Remote agents may not appear in the side panel that lists projects and agents.                                            | Open and unconfirmed. Likely cause: orchestrator-worker rows do not render the remote-child rows. See below. |

## What changed

### Iterations 1 and 2: wake a creator when remote children finish

`apps/server/src/agentGateway/remoteCompletionDelivery.ts`

- Remote creation already leaves a `synara.threads.created` recap on the parent.
  The new pass reads those recaps and starts one watcher per delegated wave.
- Iteration 1 polled each worker every 10 seconds. Iteration 2 replaced that with
  one long poll per wave (25 seconds, answered as soon as a child settles), which
  is where most of the gain came from.
- The parent is woken with one follow-up turn that carries the results as
  reference data. The message id (`gateway-wake:remote:<activityId>:message`) is
  the durable record that the wake happened, so a restart cannot wake twice and
  no migration was needed.
- It does not wake a parent that was archived, snoozed, stopped by the user, or
  that already read the results through its own `synara_wait_for_threads` call.
  A child that never started counts as settled only after a five minute grace.
- An unreachable worker is retried; it never blocks the other waves.

### Iteration 3a: local wake without the blind poll

`apps/server/src/agentGateway/deliveryLoop.ts`, `completionDelivery.ts`

- A finished turn now triggers a delivery pass immediately (using the existing
  turn-ended detector) instead of waiting out the one-second pause.
- While work is pending after a turn ended, it re-checks every 150 ms for three
  seconds, to catch the child's output settling. Otherwise it falls back to one
  second, so an idle server does no extra work.

### Iteration 3b: hear about a result inside a live turn

`completionWake: "settled_only" | "always"` on `synara_create_thread(s)`.

- `settled_only` is the default and changes nothing.
- `always` hands a child's result to its creator inside the creator's running
  turn the moment the child finishes. It never interrupts: it reuses the
  existing `auto` follow-up rule, so it steers only where the provider takes a
  message mid-turn and otherwise behaves like `settled_only`.
- The result text rides in the steer itself, because steered sends never claim
  stored results. The result is then marked consumed so the follow-up that
  resumes the creator does not repeat it.
- Known edge: if the app crashes between the steer and marking the result as
  consumed, and the parent has gone idle by the time it recovers, the parent can
  see that one result twice.

### Also in this change

- Composer prediction failures now log a failure class (timeout, spawn, CLI exit,
  bad output, model selection) instead of one undifferentiated warning.

## How it is measured

`apps/server/scripts/orchestrationBench.ts` runs the real delivery code against
an in-memory SQLite database with real timers. Worker answers and provider turns
are stubbed, so the numbers show the orchestration layer only, not model latency.

- Each trial draws random settle times, and a random moment for the delegating
  call, so discovery lag counts.
- Trials run concurrently. Remote scenarios use 8 trials, local scenarios 16 to 24.
- The remote worker stub waits the way the real wait tool does (re-read on a
  200 ms to 1 s backoff).
- Only the follow-up turn counts as a wake. Per-child context records are
  dispatched too and must not be counted; an early version of the harness did,
  and reported a false zero.
- Iteration 1 was measured with an earlier harness in which the wave already
  existed when the trial began, which slightly favours it.

```sh
cd apps/server
bun scripts/orchestrationBench.ts --label my-run
# --no-remote-pass   skip the remote watcher (the "before" for remote scenarios)
# --no-kick          local loop without turn-end events (the old fixed pause)
# --always           children ask for completionWake: always
# --trials N  --timeout-s N
```

Results are written to `benchmarks/orchestration/results/<label>.json`.

## Not done yet

- Measure T3 Code through the same scenarios, so the comparison is a number.
- T3 Code also has task handles (status and cancel for a delegated task). A parent
  here learns about a child at completion only and has no progress view or cancel.
- Local children where automatic resume is switched off (an active goal, a turn
  not started by a person or a wake, or four wakes in a row) still need the parent
  to wait in-turn.
- The remote-agent sidebar gap above. Fixing it changes visible UI, so it waits
  for explicit approval.
