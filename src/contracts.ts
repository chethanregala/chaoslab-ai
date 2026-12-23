export const stages = ['Explorer', 'Reproduction', 'Repair', 'Guardian'] as const;
export type Stage = typeof stages[number];
export const protocolVersion = 'checkout-v2';
export const decisions = {
  Explorer: 'EXPLORE_BOUNDARY', Reproduction: 'REPLAY_FAILURE', Repair: 'DELEGATE_REPAIR', Guardian: 'VERIFY_CANDIDATE',
} as const;
export type Boundary = 'decision' | 'intent' | 'capability' | 'ack';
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
