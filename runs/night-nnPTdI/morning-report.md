*Historical scheduler report (checkout-v1). Accounting reflects the moment the run stopped.*

# DEMO_LIVE morning report — night-nnPTdI

**BLOCKED** | 2026-12-22T17:26:50.707Z to 2026-12-22T19:38:14.103Z
Planned 21600000 ms; elapsed 7883396 ms. Restarts: 0.
Jobs: scheduled: 6, started: 3, completed: 2, pending: 0, deferred: 0, skipped: 3, blocked: 1, cancelled: 0, interrupted: 0, recovered: 0
Checkout nonnegative payable: 3 discoveries, 1 unique defects.

## Resources (DEMO_LIVE)
22 confirmed requests / 4826 tokens; 1 uncertain / 1366 reserved tokens.

Repair: 3 invocation intents, 3 receipts. Budget deferrals: 0.

Provider failures: invalid-request.

Account fence: 1 unresolved / 1366 reserved tokens.

## Slot 0: run-gZrK00 — COMPLETED / LOCAL_PASS
Attempts: 1; recovery events: 0.
Counterexample: [0,1]; replays: [-1,-1,-1].
Candidate: run-gZrK00/candidate.patch; Guardian: LOCAL_PASS; completed property cases: 600.
Regression: baseline red / candidate green.
Evidence: run-gZrK00/Explorer.receipt, run-gZrK00/Reproduction.receipt, run-gZrK00/Repair.receipt, run-gZrK00/Guardian.receipt.

## Slot 1: run-ZzBeUk — COMPLETED / LOCAL_PASS
Attempts: 1; recovery events: 0.
Counterexample: [0,1]; replays: [-1,-1,-1].
Candidate: run-ZzBeUk/candidate.patch; Guardian: LOCAL_PASS; completed property cases: 600.
Regression: baseline red / candidate green.
Evidence: run-ZzBeUk/Explorer.receipt, run-ZzBeUk/Reproduction.receipt, run-ZzBeUk/Repair.receipt, run-ZzBeUk/Guardian.receipt.

## Slot 2: run-EW60DU — BLOCKED / BLOCKED
Attempts: 1; recovery events: 0.
Counterexample: [0,1]; replays: [-1,-1,-1].
Candidate: run-EW60DU/candidate.patch; Guardian: no verdict; completed property cases: unknown.
Regression: baseline red / not verified.
Evidence: run-EW60DU/Explorer.receipt, run-EW60DU/Reproduction.receipt, run-EW60DU/Repair.receipt.

## Slot 3: not started — SKIPPED / UNSAFE
Attempts: 0; recovery events: 0.
Counterexample: null; replays: null.
Candidate: none recorded; Guardian: no verdict; completed property cases: unknown.
Regression: unknown / not verified.
Evidence: none verified.

## Slot 4: not started — SKIPPED / UNSAFE
Attempts: 0; recovery events: 0.
Counterexample: null; replays: null.
Candidate: none recorded; Guardian: no verdict; completed property cases: unknown.
Regression: unknown / not verified.
Evidence: none verified.

## Slot 5: not started — SKIPPED / UNSAFE
Attempts: 0; recovery events: 0.
Counterexample: null; replays: null.
Candidate: none recorded; Guardian: no verdict; completed property cases: unknown.
Regression: unknown / not verified.
Evidence: none verified.

One owner; completed slots are not replayed. Repair intents are not proof of completion. P1 historical runs are outside this schedule.
Blockers: PIPELINE, UNSAFE, UNSAFE, UNSAFE, ACCOUNTING. Review blockers and external effects before any new execution.
