# ChaosLab AI — DOT MATRIX Dashboard (P3.1)

Read-only loopback monitoring interface for ChaosLab AI autonomous software reliability engineering evidence. It does not deploy repairs, mutate source files, or trigger executions.

## Launch

From the repository root:

```powershell
npm.cmd run dashboard
```

Loopback URL:

`http://127.0.0.1:4173`

## Options

- `--root <path>` or `CHAOSLAB_EVIDENCE_ROOT=<path>`: explicit canonical repository root containing `.chaoslab/`. When executed from an isolated worktree under `.chaoslab/`, the server automatically resolves the primary repository root if no local `.chaoslab/p1/usage.sqlite` exists.
- `--port <port>` or `CHAOSLAB_DASHBOARD_PORT=<port>`: loopback port override (default `4173`).

## Views

1. **Mission Control** — Scoped KPIs, large four-agent circular-dot SVG intelligence loop (`Explorer → Reproduction → Repair → Guardian`) with continuous rectangular dotted circuit, selected evidence summary, six-hour schedule timeline, and recent milestones.
2. **Agent Intelligence** — Per-stage Omega durable identities, digests, receipts, and sanitized failure diagnostics.
3. **Defect Evidence** — Counterexample, deterministic 3× replays, Guardian verification checks, and inert UTF-8 patch text.
4. **Execution History** — Searchable (`run-` / `night-` IDs), filterable (`mode`, `verdict`), paginated (`10 / 25 / 50` rows/page) run archive.
5. **Resource Monitor** — 72-dot rolling-day capacity matrix, rolling vs. lifetime accounting, and explicit unavailable-live-quota notice.
6. **Morning Report** — Read-only viewer and restricted download links for generated `morning-report.json` / `.md`.
7. **System Health** — Local connection, freshness, evidence readability, cached `PRAGMA quick_check` ledger status, unresolved fence, and lock files (no external provider probes).

## Read-Only Safety & Concurrency Notes

- Binds strictly to loopback (`127.0.0.1`, `localhost`, or `::1`), exposes `GET` and `HEAD` only (`405` otherwise), validates `Host` and `Origin` headers (zero CORS), enforces strict `Content-Security-Policy` with zero external assets, and rejects canonical path mismatches, traversal, hardlinks (`nlink !== 1`), `.env`, and `.sqlite` downloads.
- `listRuns()` **never** opens `omega.sqlite` (timestamps come from `journal.json` and `usage.sqlite`).
- Closed historical `omega.sqlite` files are opened via `file:///...?mode=ro&immutable=1` + `PRAGMA query_only = ON` **only** for failed or integrity-invalid terminal runs and **only** when `-wal` is absent or `0` bytes; non-empty WAL files are skipped safely.
- `usage.sqlite` is opened with `{ readOnly: true }`, `PRAGMA query_only = ON`, and `PRAGMA busy_timeout = 150` (tested against disposable `DELETE`-mode concurrent writers matching current production `usage.sqlite`). Active `WAL`-mode concurrency is not universally proven, so **keep the dashboard stopped during genuine six-hour unattended scheduler runs**.
- Cold scan across `1,136` run directories takes ~`15.7–24.5 s` on Windows NTFS (`60 s` TTL cache serves warm hits in ~`13.7 ms`).
