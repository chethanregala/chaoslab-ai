import { authoritativeConfig, dashboardDefaults, type DashboardSnapshot } from './contracts.ts';
import { ChaosLabEvidenceReader, isValidNightId, isValidRunId, sha256 } from './reader.ts';

export interface SnapshotQuery {
  runId?: string;
  nightId?: string;
  force?: boolean;
}

export class DashboardSnapshotService {
  private readonly reader: ChaosLabEvidenceReader;
  private lastValid: DashboardSnapshot | null = null;
  private lastSuccessfulUpdate: string | null = null;
  private lastError: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly listeners = new Set<(snapshot: DashboardSnapshot) => void>();
  private lastEmittedHash = '';
  private tickCount = 0;

  constructor(reader: ChaosLabEvidenceReader) {
    this.reader = reader;
  }

  getSnapshot(query: SnapshotQuery = {}): DashboardSnapshot {
    const nowIso = new Date().toISOString();
    try {
      const forceHistory = Boolean(query.force);
      const nights = this.reader.listNights();
      const activeNight = nights.find(n => n.state === 'RUNNING' || n.state === 'WAITING' || n.state === 'DEFERRED') ?? null;
      const activeRunningPipeline = activeNight?.currentPipeline ?? null;
      const runs = this.reader.listRuns(forceHistory, activeRunningPipeline);

      const liveRunningRun = runs.find(r => r.verdict === 'RUNNING') ?? null;
      const activeRunId = activeRunningPipeline ?? liveRunningRun?.run ?? null;

      let chosenRunId: string | null = null;
      if (query.runId && isValidRunId(query.runId) && runs.some(r => r.run === query.runId)) {
        chosenRunId = query.runId;
      } else if (activeRunId) {
        chosenRunId = activeRunId;
      } else {
        const latestGenuine = runs.find(r => r.mode === 'DEMO_LIVE');
        chosenRunId = latestGenuine?.run ?? runs[0]?.run ?? null;
      }

      const selectedRun = chosenRunId ? this.reader.readRunDetail(chosenRunId, activeRunningPipeline) : null;

      let chosenNightId: string | null = null;
      if (query.nightId && isValidNightId(query.nightId) && nights.some(n => n.id === query.nightId)) {
        chosenNightId = query.nightId;
      } else {
        chosenNightId = activeNight?.id ?? nights[0]?.id ?? null;
      }
      const selectedNight = nights.find(n => n.id === chosenNightId) ?? null;

      const resources = this.reader.readResources();
      const health = this.reader.readSystemHealth(nights, resources, false, nowIso, null);
      const activeMode = activeNight && (activeNight.mode === 'DEMO_LIVE' || activeNight.mode === 'SIMULATED')
        ? activeNight.mode
        : liveRunningRun && (liveRunningRun.mode === 'DEMO_LIVE' || liveRunningRun.mode === 'SIMULATED')
          ? liveRunningRun.mode
          : 'IDLE';

      const stableContent = {
        activeMode,
        activeRunId,
        selectedRun,
        selectedNight,
        runsCount: runs.length,
        latestRun: runs[0]?.run ?? null,
        nights,
        resources: {
          ...resources,
          // Keep minute bucket transitions accurate while avoiding fake millisecond churn
          rollingMinute: resources.rollingMinute,
          rollingHour: resources.rollingHour,
          rollingDay: resources.rollingDay,
          lifetime: resources.lifetime,
          admission: resources.admission,
        },
        health: {
          ...health,
          lastSuccessfulUpdate: null,
        },
      };
      const snapshotHash = sha256(JSON.stringify(stableContent));
      this.lastSuccessfulUpdate = nowIso;
      this.lastError = null;
      this.tickCount += 1;

      const snapshot: DashboardSnapshot = {
        version: 1,
        generatedAt: nowIso,
        lastSuccessfulUpdate: nowIso,
        stale: false,
        snapshotHash,
        config: authoritativeConfig,
        activeMode,
        activeRunId,
        selectedRun,
        selectedNight,
        runs,
        nights,
        resources,
        health,
      };
      this.lastValid = snapshot;
      return snapshot;
    } catch (error) {
      this.lastError = 'Telemetry refresh failed';
      if (this.lastValid) {
        return {
          ...this.lastValid,
          generatedAt: nowIso,
          stale: true,
          health: {
            ...this.lastValid.health,
            stale: true,
            lastSuccessfulUpdate: this.lastSuccessfulUpdate,
            readError: this.lastError,
          },
        };
      }
      throw error;
    }
  }

  subscribe(listener: (snapshot: DashboardSnapshot) => void): () => void {
    this.listeners.add(listener);
    this.ensureTimer();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.stopTimer();
    };
  }

  private ensureTimer() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try {
        const snap = this.getSnapshot();
        if (snap.snapshotHash !== this.lastEmittedHash || snap.stale) {
          this.lastEmittedHash = snap.snapshotHash;
          for (const listener of this.listeners) listener(snap);
        }
      } catch {
        if (this.lastValid) {
          const staleSnap: DashboardSnapshot = {
            ...this.lastValid,
            generatedAt: new Date().toISOString(),
            stale: true,
            health: {
              ...this.lastValid.health,
              stale: true,
              lastSuccessfulUpdate: this.lastSuccessfulUpdate,
              readError: this.lastError ?? 'Telemetry refresh failed',
            },
          };
          for (const listener of this.listeners) listener(staleSnap);
        }
      }
    }, dashboardDefaults.fastRefreshMs);
    this.timer.unref();
  }

  stopTimer() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
