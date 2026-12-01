# Performance on the Render free budget

Phase 9 performance and release-stability record (01-12-2026, Backend AI/data). The live
deployment (ADR-0016) is one Render free web service: 512 MB RAM and 0.1 CPU, with the API run
as `node --max-old-space-size=400` in `ROLE=all` mode. Data is on MongoDB Atlas M0 and TiDB
Cloud Starter. All numbers below come from this repository's scripts on a shared 4-core laptop
whose load average was 15-30 during the runs, so read them as orders of magnitude, not
benchmarks.

## How to reproduce

| What                                 | Command                                                                                                      |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| Render-like scenario (built API)     | `npm run build -w @resolve/shared -w @resolve/api`, then `npx tsx evals/perf/render-budget.ts` in `apps/api` |
| Cold start only, with Atlas-like RTT | `BUDGET_COLD_ONLY=1 BUDGET_MONGO_RTT_MS=60 npx tsx evals/perf/render-budget.ts`                              |
| KB search and memory (in process)    | `npm run perf:kb -w @resolve/api` (nightly CI)                                                               |
| Timing budgets                       | `npm run test:timing -w @resolve/api` (nightly CI)                                                           |

`evals/perf/render-budget.ts` starts the **built** API (`dist/main.js`, `NODE_ENV=production`)
with a 400 MB heap. The API is pinned to one core with `taskset`, and when a user systemd
instance is available it also runs in a scope with `CPUQuota=10%`, which is Render's 0.1 CPU.
The script then drives a scripted day over HTTP, through the same proxy headers the edge sends:

1. sign-up and sign-in, then AI switched on (auto triage and drafts);
2. 120 KB articles, then indexing;
3. 80 tickets, each triaged and drafted by the AI layer;
4. 60 KB searches with a think time, and 15 bursts of 4 simultaneous searches;
5. 200 ticket list/detail reads from 4 agents;
6. 25 widget visitors (session, suggestion, 3 messages each);
7. a webhook endpoint and 20 more tickets;
8. 20 s for the background jobs to drain.

A preload (`evals/perf/budget-probe.mjs`, never shipped) samples event-loop delay and RSS inside
the API every 250 ms. It also stands in for the external AI services: Workers AI embeddings
(hashed vectors, 40 ms) and Groq completions (recorded eval replies, 600 ms). MongoDB is a local
replica set; `BUDGET_MONGO_RTT_MS` puts a delaying TCP proxy in front of it to imitate the
network hop to Atlas.

## Results (1 core, CPUQuota 10 %, 400 MB heap)

| Measure                                    | Result                                                                         |
| ------------------------------------------ | ------------------------------------------------------------------------------ |
| API RSS peak over the whole scenario       | **250 MiB** (heap 85 MiB); budget 480 MiB                                      |
| Event-loop delay after ready               | worst 1-second window 130 ms (sign-up hashing, KB ingestion); p95 window 37 ms |
| Event-loop delay during boot (module load) | about 1.1 s (before `/ready`)                                                  |
| Ticket list / detail                       | p50 38 / 45 ms, p95 67 / 86 ms                                                 |
| Ticket create (AI triage + draft enqueued) | p50 80 ms, p95 192 ms                                                          |
| KB search, sequential                      | p50 58 ms, p95 294 ms (the p95 is the first search, which loads the vectors)   |
| KB search, bursts of 4                     | p50 80 ms, p95 148 ms                                                          |
| Widget session / message / suggestion      | p95 78 / 175 / 41 ms                                                           |
| KB article create                          | p50 558 ms, p95 670 ms (sanitiser child process per article; see below)        |

## What was found and fixed

| Offender                                            | Before                                                                                         | Fix                                                                                                                                                                   | After                                           |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Query embeddings queued behind the request pacer    | KB search p50 62 / p95 898 ms; bursts of 4: p50 282 / p95 671 ms (evenly spaced, 200 ms apart) | Token-bucket pacer (`workers-ai.ts`): same per-minute cap, a burst of 10, and 3 tokens that ingestion never takes, so interactive queries do not wait behind indexing | p50 58 / p95 294 ms; bursts p50 80 / p95 148 ms |
| `imapflow` loaded at boot                           | module graph 2.6 s on the quota                                                                | Loaded on the first IMAP poll                                                                                                                                         | 2.35 s (-0.25 s per cold start)                 |
| Collections and indexes ensured one model at a time | see cold start below                                                                           | Six models at a time (`infra/mongo/indexes.ts`)                                                                                                                       | see cold start below                            |

### Search latency (Phase 4 M3)

`perf:kb` still names Mongo `$text` as the slowest half of a hybrid search when everything runs
on one machine: sequential p95 279 ms, of which `$text` was 275 ms. On Render that cost falls on
Atlas, not on the API's 0.1 CPU. In the production-shaped run the visible latency came from the
query embedding waiting for the request pacer, which is now fixed. Two `$text` replacements were
tried and **rejected** on the held-out split of the retrieval eval:

- **BM25 rerank of the vector candidates** (no `$text`). The tune split then chose a heavier text
  weight, and held-out quality fell: MRR 0.961 to 0.917-0.932, R@1 0.891 to 0.80-0.83. The CI
  gate would refuse it.
- **Skipping `$text` when the vector half is confident** (cosine at least 0.85). It does not
  change the ranking, but it applied to only 2 % of held-out questions, so it did nothing for
  latency.

An in-memory keyword index per workspace remains the option if Atlas `$text` turns out slow in
production. It would cost about 20 MB per full workspace next to the vector matrix, plus
tokenising every chunk on each cold load (expensive at 0.1 CPU).

### Known costs left as they are

- **Article create, about 0.55 s at 0.1 CPU.** Each save sanitises in a fresh child process (the
  Phase 4 R2 memory isolation). A warm child would have to be stopped before every PDF job to
  keep the 450 MiB worst case, and saving an article is an admin action, so the cost stays.
- **Sign-up and sign-in, about 130 ms of event-loop delay.** argon2 runs in the libuv pool, but
  the surrounding work still blocks the loop for a moment at 10 % CPU. Logins are rare compared
  with reads.

## Cold start

Render free stops an idle service. The first request after that waits for the process to start:
modules load, then MongoDB and MySQL connect, then every module ensures its collections and
indexes, then the service listens. `/ready` stays false (503) until all of that is done, and
`/health` answers as soon as the process listens.

| Time to ready (1 core, CPUQuota 10 %)   | MongoDB local | MongoDB behind 60 ms RTT (Atlas-like) |
| --------------------------------------- | ------------- | ------------------------------------- |
| Before (indexes one model at a time)    | 6.0-7.7 s     | 12.8-13.9 s                           |
| After (six models at a time, lazy IMAP) | 5.5-5.9 s     | 8.6-9.0 s                             |

About 2.3 s of this is loading the module graph on the quota (mongoose, kysely and zod are the
largest); the rest is connecting and ensuring every module's collections and indexes. On Atlas
every collection costs two round trips, which is why ensuring six at a time saves the most.

- Heavy work starts on demand only: PDF extraction and markdown sanitising run in child
  processes started per job, the local embedding model is never loaded in production, and IMAP
  loads on the first poll.
- Keep-warm: `.github/workflows/keep-warm.yml` pings every 10 minutes (DevOps, ADR-0016;
  cron-job.org is the recommended pinger). The Pages proxy waits up to 75 s for upstream headers,
  which covers a cold start (about a minute on Render free).

## Release-candidate stability

The CI job commands (API unit, widget unit, web unit, API integration, eval gate, widget e2e, full
e2e) ran three times on a clean `git archive` of `c4e617b`, each run with its own test databases.

| Job              | Run 1                        | Run 2                        | Run 3                        |
| ---------------- | ---------------------------- | ---------------------------- | ---------------------------- |
| API unit         | 497/497                      | 497/497                      | 497/497                      |
| Widget unit      | 34/34                        | 34/34                        | 34/34                        |
| Web unit (Karma) | 200/201 (5 s timeout)        | 201/201                      | 201/201                      |
| API integration  | 1008 passed, 3 workers abort | 1008 passed, 3 workers abort | 1018 passed, 5 workers abort |
| Eval gate        | refused (stale cassette)     | refused (stale cassette)     | refused (stale cassette)     |
| Widget e2e       | 3/3                          | 3/3                          | 3/3 (rerun, see below)       |
| Full e2e         | 157/157                      | 156/157, 1 flaky             | 157/157 (rerun)              |

Findings and owners. None of them is fixed by a retry or a longer timeout.

- **Native abort in integration workers (every run).** In 3-5 test files per run, always ones
  that sign up users (abuse, abuse-concurrency, authz-matrix, integrations-authz, list-ordering,
  mail-ops, rate-limits, system-lookup), the worker dies with "terminate called after throwing
  an instance of 'Napi::Error'" (SIGABRT). The rest of that file does not run (1027 tests
  expected; 9-19 never ran), and vitest exits 1. The suspect is argon2: every `PasswordHasher`
  starts its timing dummy hash at construction (`makeDummy` in `infra/security/passwords.ts`)
  and never awaits it, and these files build many instances. The same message is reproducible
  outside vitest: a worker thread with 8 `argon2.hash` calls in flight, terminated after 150 ms,
  aborted in 2 of 3 tries. Not proven to be the only path. Owner: Identity (Phase 2). Suggested
  deterministic fix: `api.stop()` awaits the hasher's pending dummy hash, and argon2 promises are
  never left unobserved in tests.
- **Karma `app.component.spec` "renders auth pages outside the shell with a disabled-success
  notice" (run 1).** The first spec of the run hit jasmine's 5 s default while the headless
  browser warmed up on a loaded machine; it passed in the other runs. Owner: Frontend. The spec
  should not depend on startup speed (no real timer or network wait).
- **e2e `ticketing-flows` "filters live in the URL and save as a server view with a count"
  (run 2, passed on retry).** After the reload the saved view "My urgent" was selected and listed
  its 3 tickets, but its `view-count` badge never appeared within 20 s. Owner: Frontend
  (Phase 6): the count of a saved custom view seems not to be loaded when that view is the
  active one on load.
- **Run 3 e2e started twice.** The first attempt's dev servers did not come up within
  Playwright's 180 s `webServer` limit while another suite loaded the machine; that is not a
  test result, and both e2e jobs passed when run again on the same tree.
- **Eval gate (all runs).** `c4e617b` carried a re-recorded Groq cassette without a new
  fingerprint, so the gate refused to replay it: a real finding, not a flake. `656f89c` (AI
  quality) fixed it; the gate passes on `bef6f02` plus the KB storage commit.
