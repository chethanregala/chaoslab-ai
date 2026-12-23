# ChaosLab AI — DOT MATRIX Dashboard (P3)

Read-only loopback monitoring interface for ChaosLab AI autonomous software reliability engineering evidence.

## Launch

From the dashboard worktree or repository root:

```powershell
npm.cmd run dashboard
```

Loopback URL:

`http://127.0.0.1:4173`

## Options

- `--root <path>` or `CHAOSLAB_EVIDENCE_ROOT=<path>`: explicit canonical repository root containing `.chaoslab/`. When executed from `.chaoslab/p3-dashboard`, the server automatically resolves the primary repository root if no local `.chaoslab/p1/usage.sqlite` exists.
- `--port <port>` or `CHAOSLAB_DASHBOARD_PORT=<port>`: loopback port override (default `4173`).

## Guarantees

- Binds strictly to loopback (`127.0.0.1`, `localhost`, or `::1`).
- Exposes `GET` and `HEAD` read-only endpoints only; never starts pipelines, schedulers, Tirion workers, Groq requests, or SQLite writes.
- Opens `usage.sqlite` and `omega.sqlite` strictly with `{ readOnly: true }`, without creating sidecars or acquiring writer locks.
- Applies a strict `Content-Security-Policy` with zero external asset requests.
