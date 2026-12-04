# Offload balancer plan

Status: implemented on branch `offload-balancer`, 2026-12-04 (`cec45ab` lock, `b039f7f` workers, `a0640b1` sender, `51ff42a` UI). Not deployed.

## Goal

Send an offloaded agent to whichever of the operator's machines has room, so heavy work leaves the
8 GB Mac. It should keep working when a machine is asleep, full, crashed or older than the
sender, and must never start the same task twice.

Out of scope: running agents on this Mac (that is the normal chat path), machines outside the
tailnet, balancing between Claude logins (CLIProxy already does that, `fill-first`).

## Where things stand

| Piece                                 | State                                                                                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Sender: `offloadClient.start()`       | Takes a named `hostId` from `offload-hosts.json`. `d1faa5c` adds `"auto"`.                                                                 |
| `d1faa5c` load signal                 | Busy chats from `GET /api/offload/chats`. That list is capped at 50 threads, leaves out subagents and knows nothing about RAM or disk.     |
| Receiver: `POST /api/offload/receive` | Accepts anything that passes auth. No limit on running agents. `Semaphore(1)` only covers receiving the upload. A repeated id returns 409. |
| Workers                               | claire is up (4 cores, 5.8 GB). rukkan-tether is down because of the lock bug below (16 cores, 15 GB, also runs the NAS and CLIProxy).     |
| UI                                    | The Offload dialog has a machine picker with no auto option.                                                                               |

### Lock bug that keeps rukkan-tether down

`DatabaseLifecycleLock` decides whether a lock's owner is still alive with `process.kill(pid, 0)`
alone. The rukkan unit runs with `PrivatePIDs=yes`, so every start is pid 1. A lock left by an
unclean stop names pid 1, and pid 1 is always alive: the new process itself. Every restart then
refuses with "owner pid 1 is live". The same mistake catches pid reuse after a reboot or inside
containers.

## Design

### Principles

1. **The worker has the final say.** The sender's choice is a hint. Each worker enforces its own
   limit, because several senders (the Mac, a phone, another Synara) can race for one slot.
2. **Retries must be safe.** Receiving the same offload id twice returns the first thread, so a
   retry after a timeout cannot start a second agent.
3. **Old peers keep working.** A new sender with an old worker, or an old sender with a new
   worker, still works, just with less information.
4. **Fail fast on dead machines.** Machines Tailscale reports offline are skipped without a
   network wait. Machines that keep failing are skipped for a while with backoff.

### Phase 0: prerequisites

| #   | Work                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Kind    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- |
| 0.1 | **Lock liveness (done, revised).** A blanket "owner pid equals my pid means stale" rule was dropped: two containers sharing a volume are both pid 1 and it would let one steal a live lock. Owners now record hostname, boot id, pid namespace and start time (Linux). A different boot of the same host, or a same-namespace pid with another start time, counts as dead. An owner in another pid namespace (systemd `PrivatePIDs`, which gives every start a new one) cannot be judged from inside, so that case is handled by the unit (0.2). | code    |
| 0.2 | **Unblock rukkan (done).** Stale lock moved to `state.sqlite.lifecycle-lock.stale-20261204`; service healthy. **Pending:** an `ExecStartPre=+` step that moves the lock aside only when no process on the host has the database open, so the next unclean stop does not repeat this.                                                                                                                                                                                                                                                             | ops     |
| 0.3 | **Providers (checked).** Claude 2.1.333 and Codex are ready on both workers, but each logs in to Claude directly (the `main` account), not through CLIProxy, so worker agents skip the account balancer. Original question: Does Synara on claire and rukkan reach Claude through CLIProxy `:8448`? Neither env file sets `ANTHROPIC_BASE_URL`, so check the Synara provider settings on each. Can it find `claude` and `codex` on the service `PATH`? Non-interactive ssh on claire found neither.                                              | check   |
| 0.4 | **Measure one agent's cost.** Peak RSS and CPU of one offloaded Claude turn on claire, so the default limits rest on numbers and not guesses.                                                                                                                                                                                                                                                                                                                                                                                                    | measure |

### Phase 1: capacity endpoint on workers

`GET /api/offload/capacity`, with the same bearer secret and 404 when Offload is off, as on the
other routes.

```jsonc
{
  "protocol": 1,
  "accepting": true, // false: draining, low disk, or at limit
  "reason": null, // short text when not accepting
  "running": 1, // threads holding an agent session, subagents included
  "maxRunning": 2,
  "cpu": { "cores": 4, "load1": 0.4 },
  "memory": { "availableBytes": 3.1e9, "totalBytes": 6.1e9 },
  "disk": { "offloadFreeBytes": 4.2e10 },
  "providers": { "claudeAgent": "ready", "codex": "missing" },
}
```

- **`running`** counts threads, subagents included, whose session or latest turn is running or
  waiting on an approval or input. It comes from the projection snapshot, the same source the
  chats route reads, without the 50-row cap.
- **`maxRunning`** comes from `SYNARA_OFFLOAD_MAX_RUNNING` if set. Otherwise it is
  `max(1, min(floor(cores / 2), floor((totalMem - 1.5 GB) / perAgent)))`, with `perAgent` taken
  from step 0.4.
- **`memory.availableBytes`** is `MemAvailable` from `/proc/meminfo` on Linux, because
  `os.freemem()` leaves out reclaimable cache. On macOS it is `os.freemem()`.
- **`providers`** reuses the existing provider health checks. It reports only "ready" or
  "missing", never paths or account details.
- **Privacy:** nothing about projects, prompts or chat titles is returned.

### Phase 2: admission control on workers

In `receive`, inside the existing `slots` permit so that check and dispatch are atomic on one
worker:

1. **Admission check.** If `running >= maxRunning`, or disk is below the current floor, or the
   requested provider is missing, return **503** with
   `{ "error": "...", "code": "offload_full" | "offload_low_disk" | "offload_provider_missing" }`.
   The receiver reads the metadata frame first, so it can refuse before unpacking the bundle.
2. **Repeated ids.** If `offload-<id>` already exists in the state dir, return 200 with the same
   `threadId` and do not touch the workspace. Today this case returns 409 "already received".
3. **Counting the new thread.** The thread is created with a queued turn, so the next capacity
   read already counts it.

### Phase 3: placement on the sender (reworks `d1faa5c`)

Pipeline for `hostId: "auto"`:

1. **Candidates.** Machines in `offload-hosts.json`, minus those Tailscale reports offline.
   `tailnetPlatforms.ts` already reads `tailscale status --json`; extend the parse with `Online`
   and use the same 5-minute cache, but online status gets a shorter cache, around 15 s.
2. **Circuit breaker.** A machine that failed recently is skipped for 30 s, doubling up to
   5 min. Any success resets it. The state lives in memory.
3. **Probe.** Read capacity from all candidates in parallel, 3 s each. A 404 means an older
   worker, so fall back to the chats probe from `d1faa5c`. Results are cached for 10 s and
   cleared after every start.
4. **Filter.** Keep machines that are accepting, have the requested provider ready, and have
   enough disk for `bundle × 4 + 3 GB`, the receiver's own rule.
5. **Rank.** `score = (running + placing) / maxRunning × weight`. Ties go to lower memory
   pressure, then listed order. `weight` stays a sender-side preference in `offload-hosts.json`
   (rukkan: 2, to keep the NAS box responsive). Limits belong to the worker, so drop
   `maxRunning` from the sender's config.
6. **Try in order.** Attempt the best machine and classify any failure:

| Failure                                       | Action                                                        |
| --------------------------------------------- | ------------------------------------------------------------- |
| Connection refused or reset before a response | Next machine; trip its breaker                                |
| 503 `offload_*`                               | Next machine                                                  |
| Timeout after the upload was sent             | Retry the same machine once (safe after Phase 2), then report |
| 401, 413, malformed, or any other 4xx         | Stop and report; another machine will not help                |

7. **One pick at a time.** Keep the serialized pick and the in-memory `placing` counter from
   `d1faa5c`. The snapshot bundle is made once and reused across attempts.
8. **Explain the choice.** Add an optional field to `OffloadJob`:
   `placement: { reason, skipped: [{ hostId, why }] }`. The UI can say why a machine was chosen,
   and the server logs the decision with `Effect.logInfo` (ids and reasons only).

Errors the user sees: "Every machine is busy (claire 2/2, rukkan offline)", "No machine has
Codex ready", "No machine answered. Check that they are awake and on Tailscale."

### Phase 4: UI (needs explicit approval under AGENTS.md)

| Change                                                                                                    | Where                                                     |
| --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| "Auto" as the first machine choice, the default when there are 2 or more machines; remember the last pick | `OffloadDialog.tsx`                                       |
| Load beside each machine: "Claire · 1/2 busy", "rukkan · offline"                                         | same picker, using the probe cache through `offload.list` |
| Success toast names the machine and why it was chosen                                                     | `OffloadDialog.tsx`                                       |
| Optional: load badges per machine in the sidebar                                                          | `OffloadSidebarSection.tsx`                               |

Use the existing `Select` and toast components and `text-ui*` sizes. Nothing new from scratch.

### Phase 5 (later, only if needed): queue when everything is full

Persist a `queued` job in `offload-jobs.json` and retry placement every 30 s with a cancel
button. It is left out of the first version because an immediate "everything is busy" is easier
to reason about.

## Contracts (all additive)

- `OFFLOAD_AUTO_HOST_ID = "auto"` (already in `d1faa5c`).
- `OffloadCapacity` schema for the new endpoint.
- `OffloadJob.placement` (optional).
- `OffloadListResult.hosts[].load` (optional), only for Phase 4.

## Tests

| Layer                   | Cases                                                                                                                                                                                                                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DatabaseLifecycleLock` | Owner pid equals own pid with another token: recovered. Different `bootId`: recovered. Same boot with a live other pid: still locked. Old owner file without `bootId`: today's behavior.                                                                                                  |
| Balancer (pure)         | Ranking, weights, ties, filters (provider, disk, accepting), breaker backoff and reset, failure classification table                                                                                                                                                                      |
| Sender integration      | `makeOffloadClient` takes an injected `fetch` and tailnet check (a test seam only, with production defaults unchanged). Two fake workers: full → next; refused → next and breaker trips; timeout → same machine retried once; 401 → stop; old worker without `/capacity` → chats fallback |
| Worker routes           | Capacity counts subagents and approvals. A full worker returns 503 before unpacking. A repeated id returns the same `threadId` and leaves the workspace alone.                                                                                                                            |
| Test hygiene            | Temp dirs and servers per file; nothing order-dependent (AGENTS.md test isolation)                                                                                                                                                                                                        |

Checks before merge: `bun run fmt:check`, `bun run lint`, `bun run typecheck`, and the server
and contracts Vitest suites through `bun run test`.

## Rollout

1. Phase 0.1 and 0.2: rukkan back up on a build with the lock fix.
2. Deploy the worker build (Phases 1 and 2) to **claire** first with `deploy.sh`. It refuses
   while turns are running and rolls back on a failed `/health`. Then rukkan. Workers are
   backward compatible: old senders never call `/capacity`, and the new 503 arrives as the
   existing error text.
3. Set `SYNARA_OFFLOAD_MAX_RUNNING` on the workers only if step 0.4 shows the computed default
   is wrong.
4. Ship the sender (Phase 3, plus Phase 4 if approved) to the Mac. Build with
   `NODE_OPTIONS=--max-old-space-size=4096` into a scratch dir and check the exit code.
5. **Live check:** offload three small tasks with Auto and confirm they spread out. Stop
   claire's server and confirm the next one goes to rukkan with "claire did not answer".
   Restart it and confirm the breaker resets.
6. **Rollback:** `deploy.sh` keeps `dist.prev` on each worker; the Mac goes back to the previous
   build. Named-machine offload keeps working throughout.

## Risks

| Risk                                                                 | Mitigation                                                                                         |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Per-agent memory is a guess                                          | Measure in step 0.4; workers can override with the env var                                         |
| Many parallel agents on one Claude login hit rate limits             | CLIProxy fails over between logins; watch its usage rows in Synara                                 |
| Agents on rukkan compete with the NAS and proxy                      | weight 2, a conservative limit, and the unit's existing `OOMScoreAdjust=200`                       |
| A repeated id hides a real conflict                                  | The id is 12 random hex characters from the sender; repeats only come from retries                 |
| Lock change weakens protection against two processes on one database | The new rules only declare an owner dead when it provably is (same pid as us, or a different boot) |

## Open decisions

1. Approve the Phase 4 UI?
2. Approve 0.2 (moving rukkan's stale lock aside and restarting the service)?
3. Queue when full (Phase 5) or fail right away (the plan's default)?
