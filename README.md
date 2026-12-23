# ChaosLab AI

**Your autonomous overnight software reliability team.**

*Discover. Reproduce. Repair. Verify. While you sleep.*

[![CI](https://github.com/chethanregala/chaoslab-ai/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/chethanregala/chaoslab-ai/actions/runs/51306750489)
[![SonarQube Cloud](https://sonarcloud.io/api/project_badges/measure?project=chethanregala_chaoslab-ai&metric=alert_status)](https://sonarcloud.io/project/overview?id=chethanregala_chaoslab-ai)
[![License: MIT](https://img.shields.io/badge/License-MIT-black.svg)](LICENSE)

ChaosLab AI is an evidence-driven autonomous software reliability engineering pipeline — **not** a generic chatbot and **not** an unrestricted self-healing production platform. It orchestrates four specialized agents through durable execution checkpoints to discover edge-case defects with property-based testing, reproduce them deterministically, delegate minimal isolated repairs to a restricted coding worker, and independently verify the candidate patch before preserving auditable evidence and a morning report.

> **Qualification status (December 23, 2026):** The integrated `main` revision ([`5589863a`](https://github.com/chethanregala/chaoslab-ai/commit/5589863a02ee85ac3ca33a51b60d9a76d9d10814)) passes `148/148` offline/simulated tests on Windows CI and a passing SonarQube Cloud quality gate (`A / A / A`, `0` bugs, `0` vulnerabilities, `0` security hotspots, `0` code smells, `83.5%` overall coverage). **The [final genuine session](runs/night-pHFtWF/README.md) stopped after 1h 6m 30.060s. The six-hour requirement was not met.**

---

## The Problem

Engineering teams routinely lose hours — or ship silent regressions — to boundary defects that slip past conventional unit tests:

- Happy-path tests rarely catch unexpected combinations like excessive discounts, empty edge inputs, or integer boundary crossings.
- When an overnight failure occurs, developers wake up to vague logs instead of a minimized counterexample, deterministic replay, and verified candidate fix.
- Asking an LLM to freely edit a repository and "self-approve" its own patch mixes probabilistic text generation with correctness authority.

## The Solution — Four-Agent Reliability Pipeline

ChaosLab AI separates **probabilistic AI decisions** from **deterministic application execution and verification**:

1. **Explorer** — Authorizes bounded property-based testing (`fast-check`, up to 200 cases before shrinking) to uncover boundary violations.
2. **Reproduction** — Authorizes deterministic 3× replay of the minimized counterexample and generates a protected regression test that must fail against the original defective source.
3. **Repair** — Authorizes exactly one minimal repair session delegated to a pinned, restricted local **Tirion** worker inside an isolated checkout with no access to protected test suites, bounded by a Windows Job Object (120 s limit).
4. **Guardian** — Independently compiles a fresh snapshot, verifies patch scope and protected-file hashes, runs existing conventional tests, runs the protected regression, and checks **600 property cases across 3 seeds**. Only Guardian can issue `LOCAL_PASS` — verifying bounded candidate repairs rather than guaranteeing defect-free software.

AI claims are never confused with verified correctness. Model `DECLINE` outcomes, malformed JSON, duplicate keys, missing receipts, or ambiguous worker intents stop execution cleanly rather than fabricating authorization.

---

## Practical Demonstrated Example: Checkout Discount Boundary

The tracked fixture [`examples/checkout/price.ts`](examples/checkout/price.ts) **intentionally omits the excessive-discount boundary** (it is a controlled demonstration fixture, not a production vulnerability). For nonnegative integer totals and discounts (`0–100,000` cents), the payable amount must never be negative.

- **Tracked fixture state:** Intentionally stays defective (`total - discount`).
- **Discovered counterexample (genuine historical runs):** `[0, 1]` (expected `0`, observed `-1`).
- **Reproduction:** Replays `[-1, -1, -1]` across 3 deterministic runs and seals a protected regression test that fails red on baseline.
- **Candidate repair:** Delegated privately inside `.chaoslab/`; the tracked source file is never overwritten automatically.
- **Guardian verdict:** Verifies protected files, patch scope, TypeScript compilation, conventional tests, protected regression, and `600` property cases (`seeds: 2026, 9339, 21824`).

---

## System Architecture

```mermaid
flowchart TB
  subgraph CTRL["Deterministic Control Plane & Storage"]
    SCHED["P2 Autonomous Scheduler\n(6h window · 6 slots @ 65 min · owner lock)"]
    LEDGER[("SQLite Usage Ledger\n.chaoslab/p1/usage.sqlite\n(rolling 1m/1h/24h fences)")]
    STORE[("Sealed Evidence Store\nmanifests · intents · SHA-256 receipts\npatches · morning reports")]
  end

  subgraph AI["Probabilistic AI Layer (Omega Core 1.8.0 + Groq openai/gpt-oss-20b)"]
    DEC["Structured JSON Decision\n(no native tool args · DECLINE preserved)"]
    ACK["Exact Acknowledgement\n(distinct durable execution identity)"]
  end

  subgraph PIPE["Bounded Capability Pipeline (checkout-v2)"]
    E["1. Explorer\nfast-check discovery\n(≤200 cases + shrink)"]
    R["2. Reproduction\n3× deterministic replay\n+ protected regression"]
    P["3. Repair\nPinned Tirion CLI worker\nisolated workspace · Win Job ≤120s"]
    G["4. Guardian\nIndependent verify\ntsc + tests + 600 cases"]
  end

  subgraph OBS["Read-Only Observability"]
    DASH["DOT MATRIX Dashboard (P3.1)\n127.0.0.1:4173 · GET/HEAD + SSE\n7 views · CSP · zero external assets"]
    RPT["Morning Report\nmorning-report.md / .json"]
  end

  SCHED -->|"admit slot (≥15m left)"| LEDGER
  SCHED --> E
  E -->|"sealed handoff"| R
  R -->|"sealed handoff"| P
  P -->|"candidate.patch"| G
  G -.->|"next slot (scheduler-gated only)"| SCHED

  AI <-->|"durable decision / ack\nper stage (8 req/pipeline)"| PIPE
  AI -->|"account tokens & headers"| LEDGER
  PIPE -->|"intents, hashes, receipts"| STORE
  SCHED -->|"state & transition snapshot"| RPT
  RPT --> STORE
  STORE -->|"read-only artifacts"| DASH
  LEDGER -->|"query_only=ON (DELETE mode)"| DASH
```

*AI inference (`Omega Core` + `Groq`) produces bounded structured authorizations and acknowledgements. Application code exclusively controls filesystem scope, executable identity, worker isolation, resource accounting, durable checkpoints, and final `Guardian` correctness verdicts.*

---

## Sponsor & Core Technology Integration

| Technology | Role in ChaosLab AI |
| --- | --- |
| **Future AGI Omega Core `1.8.0`** | Durable agent orchestration with SQLite-persisted run identities, strict structured decision/acknowledgement protocol (`checkout-v2`), and checkpoint recovery. |
| **Groq (`openai/gpt-oss-20b`)** | Specialist authorization and acknowledgement inference under strict local rolling rate/token fences (no paid fallback, no automatic retries). |
| **SonarSource Tirion (headless CLI)** | Sonar's coding agent invoked as a restricted runtime repair worker only inside an isolated checkout with pinned executable path (`CHAOSLAB_TIRION_EXE`), SHA-256 digest verification (`CHAOSLAB_TIRION_SHA256`), and Windows Job Object lifecycle bounds (`120 s`). |
| **SonarQube Cloud** | Automated remote PR and `main` quality gate scanning via GitHub Actions with `lcov.info` import (`A / A / A` ratings, `0` bugs, `0` vulnerabilities, `0` hotspots, `0` code smells on `main` `5589863a`). |
| **Node.js `24` + TypeScript `7.1.2` + `fast-check` `5.0.1`** | Native test runner, built-in `node:sqlite`, deterministic property-based testing, and zero-dependency HTTP/SSE monitoring dashboard. |

---

## Verified Achievements vs. Pending Qualification

Genuine executions, offline verification, and simulated tests are kept strictly distinct:

### 1. Remote `main` Quality Verification (Commit [`5589863a`](https://github.com/chethanregala/chaoslab-ai/commit/5589863a02ee85ac3ca33a51b60d9a76d9d10814))
- **GitHub Actions (`windows-latest`):** [Run `51306750489`](https://github.com/chethanregala/chaoslab-ai/actions/runs/51306750489) — **`SUCCESS`** (merged PR [#3](https://github.com/chethanregala/chaoslab-ai/pull/3); PR [#2](https://github.com/chethanregala/chaoslab-ai/pull/2) recognized as merged through ancestry).
- **SonarQube Cloud (`main`):** [Project Overview](https://sonarcloud.io/project/overview?id=chethanregala_chaoslab-ai) — analysis `a01b5ca6-a54f-4a54-b0c5-e5f20f401a58`, Quality Gate **`OK`**, Reliability **`A`**, Security **`A`**, Maintainability **`A`**, Coverage **`83.5%`** (new code **`83.53%`**), Duplication **`0.0%`**, Security Hotspots **`0` (`100.0%` reviewed)**, Bugs **`0`**, Vulnerabilities **`0`**, Code Smells **`0`**.

### 2. Historical Genuine (`DEMO_LIVE`) Executions (Prior Revisions)
- **Four historical genuine `LOCAL_PASS` pipelines** (prior `checkout-v1` revision):
  - `run-Mio2pn` (P1, Dec 21, 2026) — 4/4 stages, `86.780 s`, `8` Groq requests (`2,876` tokens), `1` Tirion repair (`16.282 s`), Guardian `LOCAL_PASS` (`600` property cases across seeds `2026, 9339, 21824`).
  - `run-o9u1CG` (P1) — 4/4 stages, Guardian `LOCAL_PASS`.
  - `run-gZrK00` & `run-ZzBeUk` (P2 scheduler `night-nnPTdI`) — 4/4 stages each, Guardian `LOCAL_PASS`.
- **Historical partial / blocked genuine executions (preserved verbatim):**
  - `night-nnPTdI` (P2 scheduler attempt) — blocked after approximately **2 hours and 11 minutes (`7,883,396 ms`)**: `2/6` slots completed (`run-gZrK00`, `run-ZzBeUk`), then `BLOCKED` on slot 2 (`run-EW60DU`, completed `Explorer`, `Reproduction`, `Repair`; skipped remaining `3` slots). Recorded `3` discoveries of **`1` unique defect** (repeated executions of the same checkout fixture do **not** represent multiple unique defects). Blockers recorded: `PIPELINE, UNSAFE, UNSAFE, UNSAFE, ACCOUNTING`.
  - `run-17QvYR`, `run-Aog4yb`, `run-d4mcbU` (earlier P1 attempts) — stopped with `NEEDS_REVIEW` / `BLOCKED`.
  - `run-oLa9P3` (`checkout-v2` P1.15) — stopped at Explorer validation (`NEEDS_REVIEW`, raw response not retained).
  - `run-tLWipm` (`checkout-v2` P1.16, Dec 23, 2026) — `1` Groq request (`314` tokens), sanitized diagnostic confirmed legitimate Explorer `DECLINE` (`representation: "string"`, `length: 22`); application respected the decline and halted cleanly (`NEEDS_REVIEW`, `0` repairs, `0` unresolved accounting).

### 3. Current Revision (`P1.17 + P2 + P3.1`) Offline / Simulated Verification
- **Local combined suite (`npm.cmd test --offline --cache .npm`):** **`148/148` passed** (`0` failed, `0` skipped, `0` cancelled), including `58/58` protocol tests and `8/8` dashboard tests.
- **Source-only LCOV (`20` files):** **`94.01%` lines**, `83.76%` branches, `93.09%` functions (`src/dashboard/*`: `90.68%` lines; pipeline `src/` excluding dashboard: `97.36%` lines; `0` missing CI LCOV records).
- **Simulated 4-agent pipeline:** Verified end-to-end with `8` simulated requests, `8` distinct durable Omega execution identities, `1` simulated repair, `3` deterministic replays, protected regression red→green, and `600` Guardian property cases (`LOCAL_PASS`).

### 4. Execution evidence

The [genuine unattended run logs and qualification limitations](runs/README.md) cover two separate sessions. In the [final morning report](runs/night-pHFtWF/morning-report.md), one P1.17 pipeline passed locally, Guardian declined authorization on the second, and four slots were skipped. The [isolated pull-the-plug demonstration](runs/pull-the-plug/README.md) used simulated inference and repair.

---

## DOT MATRIX Dashboard (P3.1)

Launch the read-only loopback monitoring interface from the repository root (read-only — never triggers pipelines, repairs, or deployments):

```powershell
npm.cmd run dashboard
```

Default URL: `http://127.0.0.1:4173` (optional flags: `--root <path>`, `--port <port>`, or `CHAOSLAB_EVIDENCE_ROOT` / `CHAOSLAB_DASHBOARD_PORT`). See [`dashboard/README.md`](dashboard/README.md) for full details.

- **Design system:** White canvas (`#FFFFFF`), near-black ink (`#101010`), neutral grays, and coral-blue (`#88D7DE`) reserved strictly for active or selected states. Zero external fonts or CDN assets.
- **Seven views:**
  1. **Mission Control** — Scoped KPIs, large four-agent circular-dot SVG intelligence loop (`Explorer → Reproduction → Repair → Guardian`) with continuous rectangular dotted circuit and gated return segment, selected evidence summary, six-hour schedule timeline, and recent milestones.
  2. **Agent Intelligence** — Per-stage Omega durable IDs, decision/ack digests, receipts, and sanitized failure diagnostics.
  3. **Defect Evidence** — Counterexample, 3× replay results, protected regression status, Guardian checks, and inert UTF-8 patch viewer (distinguishing candidate receipt from independent `LOCAL_PASS`).
  4. **Execution History** — Searchable (`run-` / `night-` IDs), filterable (`mode`, `verdict`), paginated (`10 / 25 / 50` rows/page) archive across all runs.
  5. **Resource Monitor** — 72-dot rolling-day capacity matrix, rolling vs. lifetime accounting breakdown, and explicit unavailable-live-quota notice.
  6. **Morning Report** — Read-only viewer and restricted download links for generated `morning-report.json` / `.md`.
  7. **System Health** — Local connection, freshness, evidence readability, ledger integrity (`PRAGMA quick_check`), unresolved fence, and scheduler lock status (does **not** claim Groq, Tirion, or SonarQube health).
- **Active-state truthfulness:** Coral-blue enlargement (`1.15×`) and subtle perimeter pulse activate only when backed by validated running evidence (demonstrated on disposable `SIMULATED` fixtures; historical runs stay monochromatic). Respects `prefers-reduced-motion` and pauses when hidden.
- **SQLite concurrency notice:** The current production ledger (`.chaoslab/p1/usage.sqlite`) uses `DELETE` journal mode, which passed concurrent read-only tests with zero sidecars. Active `WAL`-mode writer concurrency is not universally proven — **keep the dashboard stopped during a genuine six-hour unattended scheduler run** and inspect results after execution ends.

---

## Installation & Safe Execution Commands

Requires **Node.js `24.x`** (Windows PowerShell uses `npm.cmd`).

### Offline Setup & Verification (No Credentials Required)
```powershell
npm.cmd ci --ignore-scripts --strict-peer-deps --no-audit --no-fund
npm.cmd run typecheck
npm.cmd test
```

Focused suites:
```powershell
node --test tests/protocol.test.ts
node --test tests/dashboard.test.ts
node --test tests/scheduler.test.ts
```

### Simulated P2 Scheduler Demo (Offline, No Network or Tirion)
```powershell
npm.cmd run schedule -- start --simulated
npm.cmd run schedule -- status night-ABC123
npm.cmd run schedule -- resume night-ABC123
npm.cmd run schedule -- report night-ABC123
```
*(Replace `night-ABC123` with the printed schedule ID. Uses accelerated synthetic quota epochs and real local execution timestamps — not overnight qualification.)*

### Optional Tirion CLI Check
```powershell
$env:CHAOSLAB_TIRION_EXE = "<canonical-path-to-tirion.exe>"
$env:CHAOSLAB_TIRION_SHA256 = "<verified-sha256-digest>"
npm.cmd run smoke:tirion
```

### Genuine Execution (Explicit Owner Approval & Prerequisites Required)
Requires `GROQ_API_KEY` in the ignored `.env` file, canonical `CHAOSLAB_TIRION_EXE` + `CHAOSLAB_TIRION_SHA256`, local `chatgpt-2` OAuth profile, clean `.chaoslab/p1/usage.sqlite` with zero unresolved usage, and confirmed free quota:

```powershell
# Single live four-agent pipeline (refuses CI)
npm.cmd run pipeline -- --live

# Six-hour unattended scheduler (6 slots @ 65 min; explicit authorization flag)
npm.cmd run schedule -- start --live --authorize-live
```

---

## Resource Limits & Accounting

All ceilings are enforced locally by `.chaoslab/p1/usage.sqlite` (shared across pipelines; cannot observe external apps):

| Ceiling | Limit |
| --- | --- |
| Concurrent production pipelines | `1` |
| Requests per rolling minute / hour / day | `4` / `12` / `72` |
| Tokens per rolling minute / day | `4,000` / `120,000` |
| Requests per pipeline / per specialist | `8` / `2` (`decision` + `ack`) |
| Tirion repair sessions per pipeline / timeout | `1` / `120 s` |
| Overall pipeline wall limit | `15 min` |
| Scheduler window / job interval | `6 hours` / `65 min` (`0, 65, 130, 195, 260, 325` min) |
| Automatic inference retries / paid fallback | `0` / **None** |

---

## Evidence Storage & Security Boundaries

- **Private directories (ignored by Git):** `.env` and `.chaoslab/` store credentials, usage ledgers, Omega databases, stage intents, SHA-256 receipts, patches, and morning reports. Never commit them.
- **Authorization & tool isolation:** `checkout-v2` removes native tool declarations from specialist decision requests; the model returns strict structured JSON (duplicate keys, unexpected properties, wrong-stage decisions, and invalid acknowledgements are rejected).
- **Repair worker containment:** Pinned executable + SHA-256 check, isolated workspace without test suites, Windows Job Object termination on success/error/cancel/timeout. These are strong engineering safeguards, **not** a proven hostile-code sandbox.
- **Dashboard hardening:** Loopback-only (`127.0.0.1` / `localhost` / `::1`), `GET`/`HEAD` only (`405` otherwise), strict CSP (`default-src 'none'; script-src 'self'; font-src 'none'`), `Host`/`Origin` validation (zero CORS), canonical path and hardlink rejection (`nlink !== 1`), sanitized diagnostics/patches, and zero access to `.env` or `.sqlite` downloads.
- **Integrity caveat:** Hashes detect tampering within trusted local storage; they do not protect against malicious replacement of the entire local store.

---

## Real-World Use Cases

- **Demonstrated today:** Automated boundary-defect discovery, deterministic reproduction, isolated repair, and independent verification on a controlled TypeScript checkout pricing module (`examples/checkout/price.ts`).
- **Intended target teams (future roadmap):**
  - *Software engineering teams* — overnight regression hunts on critical calculation or business-logic modules.
  - *QA teams* — automatic minimization of property failures into repeatable regression tests.
  - *E-commerce & financial software* — guarding pricing, discount, tax, ledger, and rounding invariants.
  - *Open-source maintainers* — triaging edge-case defect reports with verified minimal candidate patches awaiting human PR review.

## Known Limitations

- **P1.17 has no standalone genuine qualification** yet, and **six-consecutive-hour genuine unattended qualification remains outstanding**.
- Genuine model `DECLINE` responses (observed in `run-tLWipm`) and provider-side failures remain possible.
- Arbitrary repository onboarding, multi-language support, PR auto-drafting, and remote sandboxed workers are **not** yet implemented.
- Dashboard cold scan across `1,136` run directories takes ~`15.7–24.5 s` on Windows NTFS (warm cache hits in ~`13.7 ms`; `/api/snapshot` payload ~`513 KB`).
- Animation FPS and runtime `prefers-reduced-motion` emulation were not measured in the sandboxed browser runner; genuine live active-agent animation has not yet been observed.
- Original historical 192-file/6-file aggregate hashing scripts remain unrecovered; preservation is verified via a prospective per-file SHA-256 inventory (`207` immutable entries + `6` `run-tLWipm` files + `usage.sqlite`).

## Future Roadmap

1. Complete the genuine six-consecutive-hour unattended scheduler qualification.
2. Add arbitrary repository onboarding with declarative property specs and containerized hostile-code sandboxing.
3. Slim `/api/snapshot` payloads and add incremental directory indexing for faster dashboard cold starts.
4. Support human-reviewed GitHub draft PR generation from independently verified `LOCAL_PASS` patches.

## License & Acknowledgments

Released under the [MIT License](LICENSE) © 2026 Chethan Regala.

Built solo for the **WeMakeDevs Night Shift Hackathon 2026** using **Future AGI Omega Core**, **Groq**, **SonarSource Tirion**, **SonarQube Cloud**, **fast-check**, **TypeScript**, and **Node.js 24**.
