# Development workflow

How a change goes from idea to shipped. Rules for code, UI, tests and releases stay in
[AGENTS.md](../AGENTS.md), [CONTRIBUTING.md](../CONTRIBUTING.md) and [release.md](release.md);
this file only sets the order and the gates.

## Stages

| #   | Stage     | Output                                                                                     | Exit gate                                                                                                     |
| --- | --------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| 1   | Frame     | One-paragraph goal, out-of-scope list, owner                                               | Goal is testable; any UI change is explicitly authorized (AGENTS.md)                                          |
| 2   | Plan      | `docs/plans/<name>.md` (phases, risks, rollback); ADR in `docs/adr/` if a lasting decision | Prerequisites listed and checked; migrations flagged for independent review                                   |
| 3   | Build     | Small commits on a feature branch, one concern each                                        | Reuse search done; format-only changes in their own commit                                                    |
| 4   | Verify    | Smallest relevant tests while iterating, then the full pre-PR pass                         | `fmt:check`, `lint`, `typecheck`, affected Vitest; `windows-runtime:check` / `migrations:check` when relevant |
| 5   | Review    | Diff review (`/code-review`), UI diff checked for authorization                            | No unresolved findings; unrelated changes removed                                                             |
| 6   | Integrate | PR into `main`, linked to the thread                                                       | CI green; docs synchronized                                                                                   |
| 7   | Release   | Tag: `vX.Y.Z-beta.N` first, then `vX.Y.Z`                                                  | Beta soaked; signed build and update feed checked per release.md                                              |
| 8   | Close out | Plan status updated with what shipped and what is pending                                  | Pending items have an owner and a date                                                                        |

## Timeline rules

- Every plan carries a status table: item, state (`todo`, `doing`, `done`, `blocked`), target date, evidence (commit or check).
- A plan has at most one `doing` phase. Finish or park it before starting the next.
- Dates are targets, not promises. When one slips, change the date and write why in the plan; do not delete it.
- Ship Beta before Stable. A feature that must stay out of Stable goes in `BETA_ONLY_FEATURES` ([BETA.md](../BETA.md)).
- Ops steps (service units, machine config) are plan items too, with their own evidence.

## Cadence

| When           | Do                                                                     |
| -------------- | ---------------------------------------------------------------------- |
| Start of work  | Read the plan's status table; pick the one `doing` item                |
| Each commit    | Run the smallest relevant check                                        |
| End of session | Update the plan table; commit it with the code it describes            |
| Before a PR    | Full verification pass (stage 4) and diff review (stage 5)             |
| Weekly         | Prune stale branches and plans; move finished plans to `docs/archive/` |

## Plan template

```markdown
# <Name> plan

Status: <planned | in progress | implemented on branch X, date | shipped in vX.Y.Z>

## Goal / Out of scope

## Prerequisites

## Phases

| #   | Work | State | Target | Evidence |
| --- | ---- | ----- | ------ | -------- |

## Risks and rollback

## Verification
```

## Current board

| Work                                                 | State               | Next step                                                                              |
| ---------------------------------------------------- | ------------------- | -------------------------------------------------------------------------------------- |
| Offload balancer ([plan](plans/offload-balancer.md)) | Built, not deployed | Finish 0.2 `ExecStartPre=+` lock step, 0.4 RSS/CPU measurement, then deploy to workers |
| CLI proxy usage / xAI quota (uncommitted, 17 files)  | doing               | Run checks, commit separately from offload work                                        |
