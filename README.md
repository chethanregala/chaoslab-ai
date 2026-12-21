# ChaosLab AI

*While you sleep, your software gets stronger.*

P0 validates the individual components of an overnight regression repair crew. The four-agent application and six-hour qualification are not implemented yet.

## Offline checks (Node.js 24)

```sh
npm ci --ignore-scripts --strict-peer-deps --no-audit --no-fund
npm run typecheck
npm test
```

On Windows PowerShell use `npm.cmd`. No model account or `.env` is required. The tests exercise real Omega SQLite persistence and checkpoint recovery, with a **simulated** Groq transport and deterministic tool receipt. Node generates `lcov.info` for the scripts exercised; this is not whole-project coverage. Windows CI exercises process cleanup without a Tirion install. The optional `npm.cmd run smoke:tirion` also checks the CLI version, not a live repair. Set `CHAOSLAB_TIRION_EXE` to the canonical absolute path of a trusted local `tirion.exe` and `CHAOSLAB_TIRION_SHA256` to its independently verified SHA-256 digest. No PATH lookup is used.

## P0 evidence — December 20, 2026

| Probe | Observed result |
| --- | --- |
| Live Omega Core 1.8.0 + Groq `openai/gpt-oss-20b` | Two successful requests, one registered tool call, exact receipt returned by the model. 387 prompt + 63 completion tokens. |
| SQLite and workflow recovery | Interrupted after the live step was checkpointed. A separate process resumed the workflow with the same result and no further inference. This does not prove recovery during an in-flight request. |
| Live Tirion repair on a deliberately defective fixture | The existing ChatGPT OAuth profile patched one source line. Excessive discount changed from −50 to 0. All four checks passed; the protected test fingerprint was unchanged. |
| Windows process control | Cooperative timeout and cancellation passed. An isolated Windows Job terminated a blocked test worker and its descendant. |

No raw traces, private worktrees, database files or credentials are included. Keep `.env` and `.chaoslab/` private. The live Groq probe is opt-in and disabled in CI. Tirion remains a separate subscription-backed repair worker.

**Planned P1 ceilings, not yet enforced across runs:** one concurrent Groq request; 4 requests and 4,000 tokens per minute; 72 requests and 120,000 tokens per day; an average of 12 requests/hour over six hours. Respect lower organization limits and stop on quota exhaustion; never switch to a paid fallback.

## SonarQube Cloud cutover (project administrator, only after approval)

1. Confirm GitHub Actions is enabled and `SONAR_TOKEN` exists under **Settings → Secrets and variables → Actions** with analysis permission for this project. No Groq credential belongs in CI.
2. Immediately before the first authorized CI scan, open [the linked project](https://sonarcloud.io/project/overview?id=chethanregala_chaoslab-ai) → **Administration → Analysis Method**. Switch **SonarQube Cloud Automatic Analysis** off for this project. Under **Supported analysis methods**, select **GitHub Actions**. Use the checked-in workflow; do not add a second scanner.
3. Open or update a same-repository PR targeting `main`. Check that the scan analyzed the PR head SHA, imported `lcov.info` without unresolved paths, and returned a passing quality gate. A missing, timed-out or skipped scan is not a pass. Fork and Dependabot PRs run offline tests only; require a reviewed, trusted scan before merge.
4. Only after human review and manual merge, verify the push workflow and the separate `main` gate for the merged SHA. Do not change the gate to clear failures.

The local configuration is not evidence of remote analysis. The last observed baseline gate was **Not computed**. See [SonarSource’s TypeScript coverage guide](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/test-coverage/javascript-typescript-test-coverage).
