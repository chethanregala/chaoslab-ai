import { createAgentLoopWidget, mountBrandMark } from './agents.js';

const state = {
  snapshot: null,
  view: 'mission',
  selectedRunId: null,
  selectedNightId: null,
  historyQuery: '',
  historyMode: 'ALL',
  historyVerdict: 'ALL',
  historyPageSize: 10,
  historyOffset: 0,
  historyData: { total: 0, offset: 0, limit: 10, items: [] },
  reportCache: new Map(),
  sseConnected: false,
  pollTimer: null,
  eventSource: null,
  lastRenderedHash: null,
  fetchInFlight: false,
  historyFetchInFlight: false,
  searchTimer: null,
};

const viewTitles = {
  mission: 'Mission Control',
  agents: 'Agent Intelligence',
  defect: 'Defect Evidence',
  history: 'Execution History',
  resources: 'Resource Monitor',
  report: 'Morning Report',
  health: 'System Health',
};

const el = id => document.getElementById(id);

function clearAndAppend(parent, ...children) {
  parent.replaceChildren(...children);
}

function makeEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function fmtTime(isoOrMs) {
  if (isoOrMs === null || isoOrMs === undefined) return 'Unavailable';
  const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return 'Unavailable';
  return d.toISOString().replace('T', ' ').replace('Z', ' UTC');
}

function fmtDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return 'Unavailable';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)} s`;
  const mins = Math.floor(secs / 60);
  const remS = Math.round(secs % 60);
  if (mins < 60) return `${mins}m ${remS}s`;
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  return `${hrs}h ${remM}m`;
}

function makeKvList(pairs) {
  const dl = makeEl('div', 'kv-list');
  for (const [k, v] of pairs) {
    dl.append(makeEl('div', 'kv-key', k), makeEl('div', 'kv-val', v ?? 'Unavailable'));
  }
  return dl;
}

mountBrandMark(el('brand-mark'));
const missionLoop = createAgentLoopWidget(el('agent-loop-mount'), false);
const mirrorLoop = createAgentLoopWidget(el('agent-loop-mirror'), true);

// Copy full run ID on click
el('topbar-run-btn').addEventListener('click', async () => {
  const runId = state.snapshot?.selectedRun?.run ?? state.snapshot?.selectedNight?.id;
  if (!runId) return;
  try {
    await navigator.clipboard?.writeText(runId);
    el('topbar-run-btn').textContent = `Copied ${runId}`;
    setTimeout(() => {
      if (state.snapshot) renderTopbar(state.snapshot);
    }, 1200);
  } catch {
    el('topbar-run-btn').textContent = runId;
  }
});

// Accessible tab navigation
const navButtons = Array.from(document.querySelectorAll('.nav-item'));
function switchView(nextView) {
  if (!viewTitles[nextView]) return;
  state.view = nextView;
  el('topbar-title').textContent = viewTitles[nextView];
  for (const btn of navButtons) {
    const active = btn.dataset.view === nextView;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
    btn.tabIndex = active ? 0 : -1;
  }
  for (const key of Object.keys(viewTitles)) {
    const panel = el(`panel-${key}`);
    const show = key === nextView;
    panel.hidden = !show;
    panel.classList.toggle('is-visible', show);
  }
  if (nextView === 'history') void fetchHistory();
  if (nextView === 'report' && state.selectedNightId) void loadMorningReport(state.selectedNightId);
}

navButtons.forEach((btn, idx) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
  btn.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
      e.preventDefault();
      const next = navButtons[(idx + 1) % navButtons.length];
      next.focus();
      switchView(next.dataset.view);
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const prev = navButtons[(idx - 1 + navButtons.length) % navButtons.length];
      prev.focus();
      switchView(prev.dataset.view);
    }
  });
});

document.addEventListener('visibilitychange', () => {
  document.body.classList.toggle('is-hidden', document.hidden);
});

window.addEventListener('beforeunload', () => {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
});

async function selectRun(runId) {
  state.selectedRunId = runId;
  await fetchSnapshot();
}

async function selectNight(nightId) {
  state.selectedNightId = nightId;
  await fetchSnapshot();
  if (state.view === 'report') await loadMorningReport(nightId);
}

// Execution History filters, debounced search & pagination
el('history-search').addEventListener('input', e => {
  if (state.searchTimer) clearTimeout(state.searchTimer);
  state.searchTimer = setTimeout(() => {
    state.historyQuery = String(e.target.value ?? '').trim();
    state.historyOffset = 0;
    void fetchHistory();
  }, 180);
});
el('filter-mode').addEventListener('change', e => {
  state.historyMode = e.target.value;
  state.historyOffset = 0;
  void fetchHistory();
});
el('filter-verdict').addEventListener('change', e => {
  state.historyVerdict = e.target.value;
  state.historyOffset = 0;
  void fetchHistory();
});
el('history-page-size').addEventListener('change', e => {
  state.historyPageSize = Number(e.target.value) || 10;
  state.historyOffset = 0;
  void fetchHistory();
});
el('history-prev').addEventListener('click', () => {
  if (state.historyOffset <= 0) return;
  state.historyOffset = Math.max(0, state.historyOffset - state.historyPageSize);
  void fetchHistory();
});
el('history-next').addEventListener('click', () => {
  if (state.historyOffset + state.historyPageSize >= state.historyData.total) return;
  state.historyOffset += state.historyPageSize;
  void fetchHistory();
});
el('report-night-select').addEventListener('change', e => {
  void selectNight(e.target.value);
});

async function fetchHistory() {
  if (state.historyFetchInFlight) return;
  state.historyFetchInFlight = true;
  try {
    const params = new URLSearchParams();
    if (state.historyMode !== 'ALL') params.set('mode', state.historyMode);
    if (state.historyVerdict !== 'ALL') params.set('verdict', state.historyVerdict);
    if (state.historyQuery) params.set('q', state.historyQuery);
    params.set('limit', String(state.historyPageSize));
    params.set('offset', String(state.historyOffset));
    const res = await fetch(`/api/runs?${params.toString()}`);
    if (!res.ok) return;
    state.historyData = await res.json();
    renderHistory(state.snapshot);
  } finally {
    state.historyFetchInFlight = false;
  }
}

async function loadMorningReport(nightId) {
  if (!nightId) return;
  el('download-report-json').setAttribute('href', `/api/nights/${nightId}/report?format=json&download=1`);
  el('download-report-md').setAttribute('href', `/api/nights/${nightId}/report?format=md&download=1`);
  try {
    const res = await fetch(`/api/nights/${nightId}/report?format=json`);
    const data = await res.json();
    state.reportCache.set(nightId, data);
    renderMorningReport(data);
  } catch {
    renderMorningReport({ nightId, available: false, error: 'Unable to load morning report' });
  }
}

function renderTopbar(snap) {
  const run = snap.selectedRun;
  const night = snap.selectedNight;
  const isLive = Boolean(snap.activeRunId && run && run.run === snap.activeRunId && run.verdict === 'RUNNING');

  el('topbar-run-btn').textContent = run ? run.run : (night ? night.id : 'No run selected');
  el('topbar-mode').textContent = isLive
    ? `${snap.activeMode} · ACTIVE`
    : (run ? `${run.mode} · HISTORICAL` : 'NO SELECTION');

  const verdictEl = el('topbar-verdict');
  verdictEl.textContent = run ? run.verdict : (night ? night.state : 'IDLE');
  verdictEl.className = `pill pill-strong ${isLive ? 'pill-active' : ''}`;

  const dot = el('freshness-dot');
  dot.className = `status-dot ${snap.stale ? 'is-stale' : (state.sseConnected ? 'is-live' : '')}`;
  el('freshness-text').textContent = snap.stale
    ? 'Stale snapshot'
    : (state.sseConnected ? 'Live stream connected' : 'Snapshot refreshed');
  el('topbar-updated').textContent = `Last update: ${fmtTime(snap.lastSuccessfulUpdate)}`;

  const banner = el('stale-banner');
  banner.classList.toggle('is-hidden', !snap.stale);
  if (snap.stale && snap.health?.readError) {
    el('stale-banner-text').textContent = `Last known snapshot retained (${snap.health.readError}).`;
  }

  const ctxBar = el('historical-context-note');
  if (!snap.activeRunId && run) {
    ctxBar.classList.remove('is-hidden');
    ctxBar.textContent = `No active execution in progress. Inspecting ${run.mode === 'SIMULATED' ? 'SIMULATED' : 'HISTORICAL'} run ${run.run} (${run.protocolVersion}, verdict: ${run.verdict}).`;
  } else if (snap.activeRunId && run?.mode === 'SIMULATED') {
    ctxBar.classList.remove('is-hidden');
    ctxBar.textContent = `SIMULATED FIXTURE — NOT PRODUCTION: observing active simulated run ${run.run}.`;
  } else if (!snap.activeRunId && !run) {
    ctxBar.classList.remove('is-hidden');
    ctxBar.textContent = 'No active execution and no historical run evidence found in the configured root.';
  } else {
    ctxBar.classList.add('is-hidden');
  }
}

function renderMissionControl(snap) {
  const run = snap.selectedRun;
  const night = snap.selectedNight;
  const res = snap.resources;

  const kpiCards = [
    ['SELECTED PIPELINE', 'Run & Verdict', run ? `${run.run} · ${run.verdict}` : 'None',
      run ? `${run.mode} · ${run.completed.length}/4 stages · ${fmtDuration(run.durationMs)}` : 'No execution selected'],
    ['SELECTED SCHEDULER', 'Night Session', night ? `${night.activity.completed} / ${night.activity.scheduled} jobs` : 'None',
      night ? `${night.id} · ${night.state} · Elapsed ${fmtDuration(night.elapsedMs)}` : 'No scheduler session'],
    ['ROLLING 24H CAPACITY', 'Local App Ceiling', `${res.rollingDay.requests} / ${res.ceilings.rpd} reqs`,
      `${res.rollingDay.remainingRequests} remaining · ${res.rollingDay.tokens.toLocaleString()} tok`],
    ['LIFETIME LEDGER', 'Cumulative Accounted', `${res.lifetime.accountedRequests} reqs`,
      `${res.lifetime.effectiveTokens.toLocaleString()} eff. tok (${res.lifetime.unresolvedRequests} unresolved)`],
  ];
  clearAndAppend(el('mission-kpis'), ...kpiCards.map(([scope, label, val, sub]) => {
    const card = makeEl('div', 'kpi-card');
    card.append(makeEl('div', 'kpi-scope', scope), makeEl('div', 'kpi-label', label),
      makeEl('div', 'kpi-value', val), makeEl('div', 'kpi-sub', sub));
    return card;
  }));

  el('loop-protocol-label').textContent = run ? `${run.protocolVersion} · ${run.integrityValid ? 'seals verified' : 'seal warning'}` : 'idle';
  missionLoop.update(run, snap.activeRunId, snap.stale);
  mirrorLoop.update(run, snap.activeRunId, snap.stale);

  // Selected execution evidence summary
  const g = run?.guardian;
  el('mission-guardian-verdict').textContent = g?.verdict ?? (g?.status?.toUpperCase() ?? 'UNAVAILABLE');
  clearAndAppend(el('mission-guardian-body'), makeKvList([
    ['Counterexample', run?.defect.input ? `${JSON.stringify(run.defect.input)} (exp ${run.defect.expected}, act ${run.defect.actual})` : 'Not recorded'],
    ['Candidate Patch', run?.repair.receiptPresent ? `Receipt present (${run.repair.worker ?? 'worker'})` : (run?.repair.intentPresent ? 'Intent only' : 'None')],
    ['Guardian Verdict', g ? `${g.status} (${g.verdict ?? 'no verdict'})` : 'Unavailable'],
    ['Property Cases Verified', g?.propertyCases != null ? String(g.propertyCases) : 'Not proven / unavailable'],
  ]));

  el('mission-admission-badge').textContent = res.admission;
  clearAndAppend(el('mission-resource-body'), makeKvList([
    ['Rolling 1m / 1h', `${res.rollingMinute.requests}/${res.ceilings.rpm} (1m) · ${res.rollingHour.requests}/${res.ceilings.rph} (1h)`],
    ['Rolling 24h Ceiling', `${res.rollingDay.requests} / ${res.ceilings.rpd} reqs · ${res.rollingDay.tokens.toLocaleString()} tok`],
    ['Lifetime Ok / Settled', `${res.lifetime.successfulRequests} ok · ${res.lifetime.settledFailures} settled failures`],
    ['Fence / Reservations', `${res.lifetime.unresolvedRequests} unresolved · ${res.lifetime.outstandingReservations} sending`],
  ]));

  // Timeline
  const timeline = el('timeline-grid');
  if (!night) {
    el('schedule-summary-sub').textContent = 'No autonomous schedule recorded';
    el('schedule-durations').textContent = 'Planned: — · Elapsed: —';
    clearAndAppend(timeline, makeEl('div', 'muted small', 'No scheduler session available.'));
  } else {
    el('schedule-summary-sub').textContent = `${night.id} (${night.mode}) · State: ${night.state} · Restarts: ${night.restarts}`;
    el('schedule-durations').textContent = `Planned: ${fmtDuration(night.plannedMs)} · Actual Elapsed: ${fmtDuration(night.elapsedMs)}`;
    clearAndAppend(timeline, ...night.slots.map(slot => {
      const btn = makeEl('button', `slot-card is-${slot.state.toLowerCase()}`);
      btn.type = 'button';
      if (slot.run) btn.addEventListener('click', () => void selectRun(slot.run));
      const head = makeEl('div', 'slot-head');
      const dots = makeEl('span', 'slot-dots');
      for (let i = 0; i < 4; i++) dots.appendChild(makeEl('span', 'slot-mini-dot'));
      head.append(makeEl('span', '', `SLOT ${slot.index}`), dots);
      btn.append(
        head,
        makeEl('div', 'mono small', slot.run ?? 'Not started'),
        makeEl('div', 'small', `${slot.state}${slot.verdict ? ` · ${slot.verdict}` : (slot.failure ? ` · ${slot.failure}` : '')}`),
        makeEl('div', 'mono small muted', `Due: ${fmtTime(slot.due)}`),
        makeEl('div', 'mono small muted', slot.started ? `Start: ${fmtTime(slot.started)}` : 'Start: —'),
        makeEl('div', 'mono small muted', slot.finished ? `End: ${fmtTime(slot.finished)}` : 'End: —'),
      );
      return btn;
    }));
  }

  // Recent events
  el('activity-run-label').textContent = run ? run.run : 'No run selected';
  const mList = el('milestone-list');
  if (!run || !run.milestones.length) {
    clearAndAppend(mList, makeEl('li', 'milestone-item', 'Awaiting validated execution milestones.'));
  } else {
    clearAndAppend(mList, ...run.milestones.slice(-12).reverse().map(m => {
      const li = makeEl('li', `milestone-item is-${m.status}`);
      const mark = makeEl('span', 'milestone-mark');
      mark.setAttribute('aria-hidden', 'true');
      const body = makeEl('div');
      body.append(makeEl('div', '', m.label), makeEl('div', 'mono small muted', m.source));
      const ts = makeEl('div', 'mono small muted', m.at ? fmtTime(m.at) : '—');
      li.append(mark, body, ts);
      return li;
    }));
  }
}

function renderAgentsTab(snap) {
  const run = snap.selectedRun;
  el('agents-run-label').textContent = run ? `${run.run} · ${run.protocolVersion}` : 'No run selected';
  const grid = el('specialist-grid');
  if (!run) {
    clearAndAppend(grid, makeEl('div', 'muted', 'Select a run to inspect specialist authorization details.'));
    el('diagnostic-box').classList.add('is-hidden');
    return;
  }
  clearAndAppend(grid, ...run.stages.map(s => {
    const box = makeEl('div', 'specialist-detail');
    const title = makeEl('h3', '', `${s.stage} — ${s.state.toUpperCase()} (${s.phase})`);
    box.append(title, makeKvList([
      ['Decision Run ID', s.decisionRunId ?? 'None'],
      ['Ack Run ID', s.ackRunId ?? 'None'],
      ['Decision / Ack Digest', `${s.decisionDigest ? s.decisionDigest.slice(0, 14) + '…' : '—'} / ${s.ackDigest ? s.ackDigest.slice(0, 14) + '…' : '—'}`],
      ['Capability Receipt', s.capabilityReceipt ? 'Published' : 'Missing'],
      ['Stage Receipt Sealed', s.stageReceiptSealed ? 'Verified' : 'Not sealed'],
      ['Stage Timing', s.startedAt ? `${fmtTime(s.startedAt)} → ${fmtTime(s.endedAt)}` : 'Unavailable'],
    ]));
    return box;
  }));

  const dBox = el('diagnostic-box');
  if (run.diagnostic || run.providerFailures.length) {
    dBox.classList.remove('is-hidden');
    const pairs = [];
    if (run.diagnostic) {
      pairs.push(
        ['Diagnostic Category', `${run.diagnostic.category} (${run.diagnostic.stage} · ${run.diagnostic.phase})`],
        ['Representation / Length', `${run.diagnostic.representation}${run.diagnostic.length != null ? ` (${run.diagnostic.length} chars)` : ''}`],
        ['Durable / Request ID', `${run.diagnostic.runId ?? '—'} / ${run.diagnostic.requestId ?? '—'}`],
      );
    }
    if (run.providerFailures.length) {
      pairs.push(['Provider Accounting Failures', run.providerFailures.join(', ')]);
    }
    clearAndAppend(dBox, makeEl('h3', '', 'Sanitized Failure Diagnostics'), makeKvList(pairs));
  } else {
    dBox.classList.add('is-hidden');
  }
}

function renderDefectAndGuardian(snap) {
  const run = snap.selectedRun;
  el('defect-run-label').textContent = run ? run.run : 'No run selected';
  const defBody = el('defect-evidence-body');
  const guardBody = el('guardian-evidence-body');
  const repBody = el('repair-evidence-body');

  if (!run) {
    clearAndAppend(defBody, makeEl('div', 'muted', 'No run selected.'));
    clearAndAppend(guardBody, makeEl('div', 'muted', 'No run selected.'));
    clearAndAppend(repBody, makeEl('div', 'muted', 'No run selected.'));
    return;
  }

  const d = run.defect;
  clearAndAppend(defBody, d.available ? makeKvList([
    ['Seal Integrity', d.integrityValid ? 'Verified SHA-256' : 'INVALID / TAMPERED'],
    ['Seed / Runs / Shrinks', `${d.seed ?? '—'} / ${d.runs ?? '—'} / ${d.shrinks ?? '—'}`],
    ['Shrink Path', d.path ?? 'Unavailable'],
    ['Counterexample', d.input ? JSON.stringify(d.input) : 'Unavailable'],
    ['Expected / Actual', d.expected != null && d.actual != null ? `${d.expected} / ${d.actual}` : 'Unavailable'],
    ['Deterministic Replays', d.replays ? JSON.stringify(d.replays) : 'Unavailable'],
    ['Regression Baseline Red', d.regressionVerifiedRed ? 'Verified red (3 replays)' : 'Not verified'],
  ]) : makeEl('div', 'muted', 'Defect discovery evidence not yet recorded for this run.'));

  const g = run.guardian;
  el('defect-guardian-badge').textContent = g.verdict ?? g.status.toUpperCase();
  clearAndAppend(guardBody, makeKvList([
    ['Status', g.status],
    ['Seal Integrity', g.integrityValid ? 'Verified' : 'Invalid / Missing'],
    ['TypeScript Compilation', g.compilationPassed === null ? 'Unavailable' : (g.compilationPassed ? 'Passed' : 'Not passed')],
    ['Conventional Tests', g.conventionalTestsPassed === null ? 'Unavailable' : (g.conventionalTestsPassed ? 'Passed' : 'Not passed')],
    ['Protected Regression', g.regressionPassed === null ? 'Unavailable' : (g.regressionPassed ? 'Passed' : 'Not passed')],
    ['Property Cases', g.propertyCases != null ? `${g.propertyCases} (seeds: ${g.seeds.join(', ')})` : 'Not established'],
    ['Scope & Protected Files', g.scopePassed === null ? 'Unavailable' : (g.scopePassed ? 'Verified' : 'Failed')],
  ]));

  const r = run.repair;
  el('repair-worker-badge').textContent = r.worker ?? 'No repair worker';
  const patchPre = makeEl('pre', 'code-block', r.patchText ?? 'No candidate patch recorded.');
  clearAndAppend(repBody, makeKvList([
    ['Candidate Status', g.verdict === 'LOCAL_PASS' ? 'Independently verified (LOCAL_PASS)' : (r.receiptPresent ? 'Candidate exists — NOT independently verified' : 'No candidate')],
    ['Repair Intent / Receipt', `${r.intentPresent ? 'Yes' : 'No'} / ${r.receiptPresent ? 'Yes' : 'No'}`],
    ['Duration', fmtDuration(r.durationMs)],
    ['Before / After Hash', `${r.beforeHash ? r.beforeHash.slice(0, 16) + '…' : '—'} → ${r.afterHash ? r.afterHash.slice(0, 16) + '…' : '—'}`],
    ['Scope Validation', r.scopeVerified === null ? 'Not yet run' : (r.scopeVerified ? 'Passed' : 'Failed')],
  ]), makeEl('div', 'small muted mono', 'CANDIDATE PATCH (INERT TEXT)'), patchPre);
}

function renderHistory(snap) {
  if (!snap) return;
  const strip = el('history-nights-strip');
  clearAndAppend(strip, ...snap.nights.map(n => {
    const chip = makeEl('button', `night-chip ${snap.selectedNight?.id === n.id ? 'is-selected' : ''}`);
    chip.type = 'button';
    chip.textContent = `${n.id} · ${n.mode} · ${n.state} (${n.activity.completed}/${n.activity.scheduled})`;
    chip.addEventListener('click', () => void selectNight(n.id));
    return chip;
  }));

  const { total, offset, limit, items } = state.historyData;
  const tbody = el('history-tbody');
  if (!items.length) {
    const tr = makeEl('tr');
    const td = makeEl('td', 'muted', 'No execution runs match the selected search or filters.');
    td.colSpan = 8;
    tr.appendChild(td);
    clearAndAppend(tbody, tr);
    el('history-count').textContent = 'Showing 0 of 0 runs';
    el('history-page-info').textContent = 'Page 0 of 0';
    el('history-prev').disabled = true;
    el('history-next').disabled = true;
    return;
  }

  clearAndAppend(tbody, ...items.map(r => {
    const tr = makeEl('tr', `history-row ${snap.selectedRun?.run === r.run ? 'is-selected' : ''}`);
    tr.tabIndex = 0;
    const activate = () => { void selectRun(r.run); };
    tr.addEventListener('click', activate);
    tr.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(); } });
    tr.append(
      makeEl('td', 'mono', r.run),
      makeEl('td', 'mono', r.mode),
      makeEl('td', 'mono', r.supported ? r.protocolVersion : `${r.protocolVersion} (unsupported)`),
      makeEl('td', 'mono small', fmtTime(r.startedAt)),
      makeEl('td', 'mono', `${r.completed.length}/4`),
      makeEl('td', 'mono', r.verdict),
      makeEl('td', 'mono', `${r.requests ?? '—'} / ${r.tokens ?? '—'}`),
      makeEl('td', 'mono', `${r.repairCount} / ${r.propertyCases ?? '—'}`),
    );
    return tr;
  }));

  const startNum = offset + 1;
  const endNum = Math.min(offset + items.length, total);
  const pageNum = Math.floor(offset / limit) + 1;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  el('history-count').textContent = `Showing ${startNum}–${endNum} of ${total} runs`;
  el('history-page-info').textContent = `Page ${pageNum} of ${totalPages}`;
  el('history-prev').disabled = offset <= 0;
  el('history-next').disabled = offset + limit >= total;
}

function renderResources(snap) {
  const res = snap.resources;
  el('resource-admission-pill').textContent = `LOCAL ADMISSION: ${res.admission}`;
  el('resource-model-label').textContent = `${res.model} · ${res.source}`;

  const dotsGrid = el('capacity-dots-grid');
  const total = res.ceilings.rpd;
  const consumed = Math.min(total, res.rollingDay.requests);
  const dotEls = [];
  for (let i = 0; i < total; i++) {
    dotEls.push(makeEl('span', `cap-dot ${i < consumed ? 'is-consumed' : 'is-remaining'}`));
  }
  clearAndAppend(dotsGrid, ...dotEls);
  dotsGrid.setAttribute('aria-label', `${consumed} of ${total} rolling-day requests consumed; ${total - consumed} remaining`);
  el('capacity-legend').textContent = `Consumed (rolling 24h): ${consumed} black dots · Remaining (rolling 24h): ${total - consumed} coral-blue dots · Application ceiling: ${total}/day`;

  clearAndAppend(el('resource-metrics-body'), makeKvList([
    ['Rolling 1-minute', `${res.rollingMinute.requests} / ${res.ceilings.rpm} req · ${res.rollingMinute.tokens} / ${res.ceilings.tpm} tok`],
    ['Rolling 1-hour', `${res.rollingHour.requests} / ${res.ceilings.rph} req · ${res.rollingHour.tokens} tok`],
    ['Rolling 24-hour', `${res.rollingDay.requests} / ${res.ceilings.rpd} req · ${res.rollingDay.tokens} / ${res.ceilings.tpd} tok`],
    ['Lifetime Accounted', `${res.lifetime.accountedRequests} req (${res.lifetime.successfulRequests} ok, ${res.lifetime.settledFailures} settled failures)`],
    ['Lifetime Effective Tokens', `${res.lifetime.effectiveTokens.toLocaleString()} (${res.lifetime.successfulTokens} ok + ${res.lifetime.settledFailureTokens} settled)`],
    ['Unresolved Reservations', `${res.lifetime.unresolvedRequests} unresolved · ${res.lifetime.outstandingReservations} sending (${res.lifetime.reservedTokens} tok)`],
    ['Settlements / Failures', `${res.lifetime.settlements} settlements · ${res.lifetime.providerFailures} provider failure records`],
    ['Events / Protocol Events', `${res.lifetime.accountingEvents} / ${res.lifetime.protocolEvents}`],
  ]));

  const hq = res.historicalProviderQuota;
  clearAndAppend(el('provider-headers-body'), makeKvList([
    ['Live Provider Quota', 'Unavailable (no live probes performed)'],
    ['Last Header Observed At', fmtTime(hq.observedAt)],
    ['Historical Requests Left', hq.requestsLeft != null ? String(hq.requestsLeft) : 'Unavailable'],
    ['Historical Tokens Left / Limit', hq.tokensLeft != null ? `${hq.tokensLeft} / ${hq.tokenLimit ?? '—'}` : 'Unavailable'],
    ['Scope Warning', hq.note],
  ]));
}

function renderReportSelector(snap) {
  const sel = el('report-night-select');
  const prev = state.selectedNightId ?? snap.selectedNight?.id ?? '';
  clearAndAppend(sel, ...snap.nights.map(n => {
    const opt = makeEl('option', '', `${n.id} (${n.mode} · ${n.state})`);
    opt.value = n.id;
    return opt;
  }));
  if (prev && snap.nights.some(n => n.id === prev)) {
    sel.value = prev;
    state.selectedNightId = prev;
  } else if (snap.nights[0]) {
    sel.value = snap.nights[0].id;
    state.selectedNightId = snap.nights[0].id;
  } else {
    state.selectedNightId = null;
  }
  if (state.selectedNightId) {
    el('download-report-json').setAttribute('href', `/api/nights/${state.selectedNightId}/report?format=json&download=1`);
    el('download-report-md').setAttribute('href', `/api/nights/${state.selectedNightId}/report?format=md&download=1`);
  } else {
    el('download-report-json').setAttribute('href', '#');
    el('download-report-md').setAttribute('href', '#');
  }
}

function renderMorningReport(report) {
  const sumEl = el('morning-report-summary');
  const mdEl = el('morning-report-md');
  if (!report || !report.available) {
    clearAndAppend(sumEl, makeEl('div', 'muted', report?.error ?? 'Morning report unavailable.'));
    mdEl.textContent = 'No generated morning report available for this schedule.';
    return;
  }
  const j = report.jsonReport ?? {};
  const act = j.activity ?? {};
  const res = j.resources ?? {};
  clearAndAppend(sumEl, makeKvList([
    ['Session / State', `${String(j.id ?? report.nightId)} · ${String(j.state ?? 'UNKNOWN')}`],
    ['Mode / Integrity', `${String(j.mode ?? '—')} · ${report.integrityValid ? 'Verified' : 'Integrity warning'}`],
    ['Actual Duration', fmtDuration(typeof j.elapsedMs === 'number' ? j.elapsedMs : null)],
    ['Jobs (Sched/Done/Blocked/Skip)', `${act.scheduled ?? '—'} / ${act.completed ?? '—'} / ${act.blocked ?? '—'} / ${act.skipped ?? '—'}`],
    ['Unique Defects / Repairs', `${j.uniqueDefects ?? '—'} / ${res.repairReceipts ?? '—'} receipts`],
    ['Resources', res.requests != null ? `${res.requests} reqs / ${res.tokens} tok (${res.uncertain ?? 0} uncertain)` : 'Unavailable'],
    ['Blockers', Array.isArray(j.blockers) && j.blockers.length ? j.blockers.join(', ') : 'None'],
    ['Recommended Action', String(j.action ?? '—')],
  ]));
  mdEl.textContent = report.markdownText ?? 'Markdown report missing.';
}

function renderHealth(snap) {
  const h = snap.health;
  el('health-root-label').textContent = `Evidence root: ${h.evidenceRootLabel}`;
  const tiles = [
    ['Dashboard Connection', state.sseConnected ? 'SSE Connected' : 'HTTP Polling Fallback', state.sseConnected ? 'Delta updates active' : 'Bounded 2s polling'],
    ['Telemetry Freshness', h.stale ? 'STALE' : 'FRESH', fmtTime(h.lastSuccessfulUpdate)],
    ['Evidence Integrity', h.evidenceReadable ? 'READABLE' : 'UNAVAILABLE', h.evidenceRootConfigured ? 'Canonical root verified' : 'Directory missing'],
    ['Accounting Ledger', h.ledgerReadable ? `READABLE (${h.ledgerIntegrity})` : 'UNAVAILABLE', 'Read-only, query_only=ON'],
    ['Unresolved Fence', h.accountFence ? `${h.accountFence.uncertain} uncertain` : 'Unavailable', h.accountFence ? `${h.accountFence.reserved} reserved tokens` : '—'],
    ['Selected Scheduler', h.schedulerState, `owner.sqlite: ${h.lockFilesPresent.ownerLock} · live.sqlite: ${h.lockFilesPresent.liveLock}`],
  ];
  clearAndAppend(el('system-health-grid'), ...tiles.map(([k, v, s]) => {
    const t = makeEl('div', 'health-tile');
    t.append(makeEl('div', 'kpi-scope', k), makeEl('div', 'mono', v), makeEl('div', 'small muted', s));
    return t;
  }));

  const bBox = el('health-blockers-box');
  if (h.knownBlockers.length) {
    clearAndAppend(bBox, makeEl('h3', '', 'Observable Blockers'), ...h.knownBlockers.map(b => makeEl('div', 'banner', b)));
  } else {
    clearAndAppend(bBox, makeEl('div', 'muted small', 'No active accounting or scheduler blockers observed.'));
  }
}

function renderAll(snap) {
  state.snapshot = snap;
  renderTopbar(snap);
  renderMissionControl(snap);
  renderAgentsTab(snap);
  renderDefectAndGuardian(snap);
  renderResources(snap);
  renderReportSelector(snap);
  renderHealth(snap);
  if (state.view === 'history') renderHistory(snap);
  if (state.view === 'report' && state.selectedNightId && !state.reportCache.has(state.selectedNightId)) {
    void loadMorningReport(state.selectedNightId);
  }
}

async function fetchSnapshot() {
  if (state.fetchInFlight) return;
  state.fetchInFlight = true;
  try {
    const params = new URLSearchParams();
    if (state.selectedRunId) params.set('run', state.selectedRunId);
    if (state.selectedNightId) params.set('night', state.selectedNightId);
    const qs = params.toString();
    const res = await fetch(`/api/snapshot${qs ? `?${qs}` : ''}`);
    if (!res.ok) throw Error(`HTTP ${res.status}`);
    const snap = await res.json();
    state.lastRenderedHash = snap.snapshotHash;
    renderAll(snap);
  } finally {
    state.fetchInFlight = false;
  }
}

function startPollingFallback() {
  if (state.pollTimer) return;
  state.pollTimer = setInterval(() => {
    if (document.hidden) return;
    fetchSnapshot().catch(() => {
      if (state.snapshot) renderTopbar({ ...state.snapshot, stale: true });
    });
  }, 2000);
}

function connectEvents() {
  if (state.eventSource) state.eventSource.close();
  const es = new EventSource('/api/events');
  state.eventSource = es;
  es.addEventListener('open', () => {
    state.sseConnected = true;
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
    if (state.snapshot) renderTopbar(state.snapshot);
  });
  es.addEventListener('snapshot', evt => {
    try {
      const snap = JSON.parse(evt.data);
      if (state.selectedRunId && snap.selectedRun?.run !== state.selectedRunId) {
        void fetchSnapshot();
        return;
      }
      if (snap.snapshotHash !== state.lastRenderedHash || snap.stale) {
        state.lastRenderedHash = snap.snapshotHash;
        renderAll(snap);
      }
    } catch {
      // Ignore malformed SSE frame
    }
  });
  es.addEventListener('error', () => {
    state.sseConnected = false;
    if (state.snapshot) renderTopbar({ ...state.snapshot, stale: true });
    startPollingFallback();
  });
}

await fetchSnapshot().catch(() => {});
await fetchHistory().catch(() => {});
connectEvents();
