# Final genuine session · night-pHFtWF

> The six-hour unattended qualification was not achieved. The final genuine session lasted 1 hour, 6 minutes and 30 seconds before safely stopping following a Guardian authorization decline.
>
> The published evidence records actual outcomes and does not claim compliance with the six-hour requirement.

**MP040_GENUINE_PARTIAL_BLOCKED** · P1.17, `checkout-v2`, runtime `c4433f4eb07238d0d920d94140a62d077cee3e50`.

On December 23, 2026, the scheduler ran from **17:42:54.085 to 18:49:24.145 IST** (3,990,060 of 21,600,000 planned milliseconds). It completed one pipeline, blocked one and skipped four as unsafe. No restarts or recoveries occurred.

| Pipeline | Groq requests | Measured tokens | Outcome |
|---|---:|---:|---|
| [run-A27rxR](evidence/run-A27rxR.json) | 8 | 2,264 | Four specialists completed. Guardian verified the repair locally with 600 property cases. |
| [run-IbzGOk](evidence/run-IbzGOk.json) | 7 | 1,941 | Repair completed. Guardian declined authorization; no verification verdict. |

Both runs reproduced the same excessive-discount defect three times: `payable(0, 1)` returned `-1` instead of `0`. Tirion produced two repair receipts, but **only the first candidate was independently verified**. Its protected regression failed before and passed after repair.

The second pipeline's seventh provider request succeeded. The [sanitized decision diagnostic](guardian-decision.json) records a valid `DECLINE`. Guardian's deterministic verification capability did not execute. The underlying reason is unknown. The report's `latestGuardian: LOCAL_PASS` refers to the first pipeline only.

Total: 15 genuine requests, 4,205 measured tokens, one unique defect, zero unresolved requests and zero provider failures during this session.

[Scheduler morning report](morning-report.md) · [Report JSON](morning-report.json) · [Terminal status](status.json) · [All sessions](../README.md)
