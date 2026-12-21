export const stages = ['Explorer', 'Reproduction', 'Repair', 'Guardian'] as const;
export type Stage = typeof stages[number];
export type Mode = 'SIMULATED' | 'DEMO_LIVE';
export interface Finding {
  seed: number; path: string; shrinks: number; runs: number;
  input: [number, number]; expected: number; actual: number;
}
export interface Regression {
  finding: Finding; replays: number[]; baseline: string; tests: string; regression: string;
}
export interface Repair {
  before: string; after: string; patch: string; worker: 'offline fixture' | 'Tirion'; durationMs: number;
}
export type Verdict = 'LOCAL_PASS' | 'REJECTED' | 'BLOCKED' | 'NEEDS_REVIEW';
export interface Verification {
  verdict: Verdict; checks: string[]; seeds: number[];
}
export interface Evidence {
  Explorer: Finding; Reproduction: Regression; Repair: Repair; Guardian: Verification;
}
