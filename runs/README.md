# Execution evidence

> The six-hour unattended qualification was not achieved. The final genuine session lasted 1 hour, 6 minutes and 30 seconds before safely stopping following a Guardian authorization decline.
>
> The published evidence records actual outcomes and does not claim compliance with the six-hour requirement.

| Genuine session | Protocol | Elapsed | Completed / blocked / skipped | Scheduler report |
|---|---|---:|---:|---|
| [Final: night-pHFtWF](night-pHFtWF/README.md) | checkout-v2 | 1:06:30.060 | 1 / 1 / 4 | [BLOCKED](night-pHFtWF/morning-report.md) |
| [Earlier: night-nnPTdI](night-nnPTdI/README.md) | checkout-v1 | 2:11:23.396 | 2 / 1 / 3 | [BLOCKED](night-nnPTdI/morning-report.md) |

These sessions ran separately. Neither lasted six hours. Discoveries count repeated observations of the same checkout defect, not distinct bugs.

- [Isolated pull-the-plug demonstration](pull-the-plug/README.md): real process interruption, simulated inference and repair. It adds no time to either session.
- [Historical CI and SonarQube results](quality.md): checks on a specific integrated revision, not verification of every candidate.

Reports retain scheduler timestamps and references to local artifact names. Those names are not download links. Only selected evidence is public; private databases, prompts, logs and internal request identifiers are excluded.
