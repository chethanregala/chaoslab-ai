# ChaosLab AI

*While you sleep, your software gets stronger.*

P1 connects four Omega agents in a local demonstration. **`examples/checkout/price.ts` intentionally omits the excessive-discount boundary.** It is not a production vulnerability. For nonnegative integer totals and discounts (0–100,000 cents), payable must never be negative. The tracked sample stays defective; the candidate stays private for review.

**Local qualification (December 21, 2026):** One genuine four-agent run completed in 86.780 seconds with eight Groq requests (2,876 tokens) and one restricted Tirion repair. Guardian verified the protected regression and 600 property cases across three seeds, returning `LOCAL_PASS`. This is not a remote SonarQube result. The isolated checkout, restricted tools and process supervision are safeguards, not a proven hostile-code sandbox. Durable checkpoints support recovery; the P2 scheduler below is separate from that evidence. A dashboard and genuine six-hour qualification remain future work.

## Offline checks (Node.js 24)

```sh
npm ci --ignore-scripts --strict-peer-deps --no-audit --no-fund
npm run typecheck
npm test
```

On Windows PowerShell use `npm.cmd`. No model account or `.env` is required. The tests exercise real Omega SQLite persistence and checkpoint recovery, with a **simulated** Groq transport and deterministic tool receipt. Node generates `lcov.info` for scripts, `src` and the checkout sample; private generated snapshots are not application source. The P1 tests use a simulated model and fixture worker, not live qualification. Windows CI exercises process cleanup without a Tirion install. The optional `npm.cmd run smoke:tirion` also checks the CLI version, not a live repair. Set `CHAOSLAB_TIRION_EXE` to the canonical absolute path of a trusted local `tirion.exe` and `CHAOSLAB_TIRION_SHA256` to its independently verified SHA-256 digest. No PATH lookup is used.

## P2 — local overnight scheduler

```powershell
npm.cmd run schedule -- start --simulated
npm.cmd run schedule -- status night-ABC123
npm.cmd run schedule -- resume night-ABC123
npm.cmd run schedule -- report night-ABC123
node --test tests/scheduler.test.ts
```

Replace `night-ABC123` with the printed identity. The simulation runs two local Omega pipelines ten seconds apart in a two-minute window, finishing early. Fixture requests use synthetic quota time (75 minutes between job epochs); execution timestamps are real. No network or Tirion. The scheduler suite includes a disposable child-process kill/restart demo, **not** overnight qualification. Ctrl+C cancels rather than simulating a crash. Use `resume` after abrupt termination; terminal schedules only regenerate reports. An ambiguous intent blocks review rather than replaying the worker.

Private `.chaoslab/p2/<id>/` contains atomic scheduler state, version 1 `status.json`, per-run evidence and final `morning-report.md` / `.json`. Times are Unix milliseconds, slots zero-based. `status` reads current receipts and ledger, including during a job; the file is a transition/wait snapshot, not a liveness guarantee. Null accounting means unavailable. Counts in SIMULATED are fixture usage only. Treat the private tree as trusted local storage; hashes detect corruption, not malicious replacement. Run one checkout on a local disk, not shared storage. Do not launch P1 or probes alongside a schedule.

**Future only, separate approval required:** `npm.cmd run schedule -- start --live --authorize-live` or `npm.cmd run schedule -- resume night-ABC123 --authorize-live`. Requires all P1 prerequisites below, the original accessible ledger with no unresolved usage, and approved unattended permissions and free quota. Never copy or recreate the ledger. Six hours, six slots 65 minutes apart, one pipeline at a time, 15 minutes required at admission. Conservative preflight can defer even with partial quota. No inference retries. A blocked, missed or interrupted schedule is not proof of uninterrupted qualification.

## P1 — one live demonstration (Windows, explicit approval required)

From the repository root, use the trusted executable and digest above, the worker's `chatgpt-2` OAuth profile name (configure it locally, never commit credentials) and `GROQ_API_KEY` in the ignored `.env`. Confirm free quota before starting. Do not run concurrent copies or the separate P0 probes during qualification. The CLI refuses CI. No alternate provider or automatic publication.

```powershell
npm.cmd run pipeline -- --live
```

For a separately approved resume, append the existing checkpointed run ID to the command. Omitting the ID starts a fresh run.

1. Explorer runs seeded fast-check (200 cases maximum before shrinking) and records the observed seed, path and amounts.
2. Reproduction checks the discovery, replays it three times and runs an assertion generated from bounded integers against the baseline.
3. Repair invokes one pinned Tirion worker with only read/edit tools in an isolated checkout. The worker sees neither test suite in its workspace. A Windows Job bounds its lifetime to 120 seconds.
4. Guardian allows only a return-expression change, rechecks the red baseline, compiles a fresh snapshot, runs both tests and checks three seeds. `LOCAL_PASS` is local evidence only. `REJECTED` means verification failed, `BLOCKED` indicates an operational stop and `NEEDS_REVIEW` indicates incomplete or uncertain evidence. Never apply a patch based on model text.

Keep `.chaoslab/p1/` private. Each `run-*` contains a mode-bound manifest, Omega SQLite runs, journal, checkpoint, stage intents, hashed JSON evidence and receipts, baseline, worker isolation, patch and status as far as execution reached. An interrupted run may have no final status. Hashes detect changes, not malicious replacement of the entire store. Resume validates completed receipts and skips their side effects. An intent without a receipt requires manual investigation; never delete it to retry. Unknown provider outcomes also fence the shared ledger pending reconciliation. No automatic inference or repair retries. This is not six-hour qualification.

## P0 evidence — December 20, 2026

| Probe | Observed result |
| --- | --- |
| Live Omega Core 1.8.0 + Groq `openai/gpt-oss-20b` | Two successful requests, one registered tool call, exact receipt returned by the model. 387 prompt + 63 completion tokens. |
| SQLite and workflow recovery | Interrupted after the live step was checkpointed. A separate process resumed the workflow with the same result and no further inference. This does not prove recovery during an in-flight request. |
| Live Tirion repair on a deliberately defective fixture | The existing ChatGPT OAuth profile patched one source line. Excessive discount changed from −50 to 0. All four checks passed; the protected test fingerprint was unchanged. |
| Windows process control | Cooperative timeout and cancellation passed. An isolated Windows Job terminated a blocked test worker and its descendant. |

No raw traces, private worktrees, database files or credentials are included. Keep `.env` and `.chaoslab/` private. The live Groq probe is opt-in and disabled in CI. Tirion remains a separate subscription-backed repair worker.

**P1 live ceilings (`.chaoslab/p1/usage.sqlite`, shared across pipeline runs):** one concurrent Groq request; 4 requests and 4,000 tokens per minute; 72 requests and 120,000 tokens per day; 12 requests per rolling hour. Each agent gets one request and one receipt continuation. The first request obtains current Groq headers; lower remaining capacity constrains follow-ups. Missing quota or usage, network errors and refusals stop execution. The ledger cannot observe other applications' requests.

## SonarQube Cloud verification (existing GitHub Actions integration)

1. Confirm GitHub Actions is enabled and `SONAR_TOKEN` exists under **Settings → Secrets and variables → Actions** with analysis permission for this project. No Groq credential belongs in CI.
2. Use the checked-in GitHub Actions workflow for [the linked project](https://sonarcloud.io/project/overview?id=chethanregala_chaoslab-ai). Keep Automatic Analysis off; do not add a second scanner.
3. Open or update a same-repository PR targeting `main`. Check that the scan analyzed the PR head SHA, imported `lcov.info` without unresolved paths, and returned a passing quality gate. A missing, timed-out or skipped scan is not a pass. Fork and Dependabot PRs run offline tests only; require a reviewed, trusted scan before merge.
4. Only after human review and manual merge, verify the push workflow and the separate `main` gate for the merged SHA. Do not change the gate to clear failures.

The local configuration is not evidence of remote analysis. The approved P0 main baseline passed; P1 requires its own remote analysis. See [SonarSource’s TypeScript coverage guide](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/test-coverage/javascript-typescript-test-coverage).
