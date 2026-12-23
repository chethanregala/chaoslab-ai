const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

export function mountBrandMark(container) {
  container.replaceChildren();
  const svg = svgEl('svg', { viewBox: '0 0 36 36', width: 36, height: 36 });
  const pattern = [
    [6, 6, 1], [14, 6, 1], [22, 6, 1], [30, 6, 0],
    [6, 14, 1], [14, 14, 0], [22, 14, 2], [30, 14, 1],
    [6, 22, 1], [14, 22, 2], [22, 22, 1], [30, 22, 1],
    [6, 30, 0], [14, 30, 1], [22, 30, 1], [30, 30, 1],
  ];
  for (const [cx, cy, kind] of pattern) {
    if (kind === 0) continue;
    svg.appendChild(svgEl('circle', {
      cx, cy, r: 2.5,
      fill: kind === 2 ? '#88D7DE' : '#101010',
      stroke: kind === 2 ? '#101010' : 'none',
      'stroke-width': kind === 2 ? '0.7' : '0',
    }));
  }
  container.appendChild(svg);
}

// Original circular-dot bot silhouettes in a unified 120x120 coordinate space.
function buildBotDots(kind) {
  const dots = [];
  const add = (coords, r = 2.6) => {
    for (const [cx, cy] of coords) dots.push({ cx, cy, r });
  };

  if (kind === 'Explorer') {
    // Elevated antenna mast, concentric radar sweep arc, domed visor head, compact scanning chassis
    add([[60, 10]], 3.6);
    add([[60, 20]], 2.2);
    add([[44, 16], [52, 13], [68, 13], [76, 16]], 2.0);
    add([[36, 22], [84, 22]], 1.7);
    // Domed head perimeter + interior
    add([[42, 30], [51, 28], [60, 27], [69, 28], [78, 30]], 2.6);
    add([[34, 38], [43, 38], [52, 38], [68, 38], [77, 38], [86, 38]], 2.6);
    // Wide visor band
    add([[32, 47], [41, 47], [51, 47], [60, 47], [69, 47], [79, 47], [88, 47]], 2.9);
    add([[34, 56], [43, 56], [52, 56], [60, 56], [68, 56], [77, 56], [86, 56]], 2.6);
    add([[40, 64], [50, 64], [60, 64], [70, 64], [80, 64]], 2.5);
    // Scanning chassis
    add([[38, 74], [48, 74], [60, 74], [72, 74], [82, 74]], 2.6);
    add([[38, 83], [48, 83], [60, 83], [72, 83], [82, 83]], 2.6);
    add([[42, 92], [52, 92], [68, 92], [78, 92]], 2.4);
    // Ground radar sweep baseline
    add([[26, 102], [38, 102], [50, 102], [60, 102], [70, 102], [82, 102], [94, 102]], 2.0);
  } else if (kind === 'Reproduction') {
    // Symmetrical twin-sensor repeatability silhouette with mirrored double-frame lattice
    add([[38, 18], [82, 18]], 3.0);
    add([[38, 27], [47, 27], [73, 27], [82, 27]], 2.5);
    add([[30, 36], [39, 36], [48, 36], [72, 36], [81, 36], [90, 36]], 2.6);
    add([[28, 45], [37, 45], [47, 45], [60, 45], [73, 45], [83, 45], [92, 45]], 2.7);
    add([[28, 54], [37, 54], [60, 54], [83, 54], [92, 54]], 2.8);
    add([[30, 63], [39, 63], [49, 63], [60, 63], [71, 63], [81, 63], [90, 63]], 2.6);
    // Twin vertical echo columns
    add([[34, 74], [44, 74], [54, 74], [66, 74], [76, 74], [86, 74]], 2.6);
    add([[34, 83], [44, 83], [60, 83], [76, 83], [86, 83]], 2.6);
    add([[34, 92], [44, 92], [76, 92], [86, 92]], 2.5);
    add([[36, 101], [46, 101], [74, 101], [84, 101]], 2.3);
  } else if (kind === 'Repair') {
    // Precision flat-crown engineering frame with articulated caliper/wrench dot arms + patch core
    add([[38, 20], [49, 20], [60, 20], [71, 20], [82, 20]], 2.6);
    add([[36, 29], [46, 29], [60, 29], [74, 29], [84, 29]], 2.6);
    add([[36, 38], [47, 38], [56, 38], [64, 38], [73, 38], [84, 38]], 2.6);
    add([[38, 47], [48, 47], [72, 47], [82, 47]], 2.6);
    // Articulated caliper arms cradling centered patch node
    add([[18, 52], [25, 57], [38, 57], [48, 57], [60, 57], [72, 57], [82, 57], [95, 57], [102, 52]], 2.7);
    add([[16, 62], [23, 66], [38, 66], [50, 66], [60, 66], [70, 66], [82, 66], [97, 66], [104, 62]], 2.6);
    add([[19, 72], [28, 75], [38, 75], [60, 75], [82, 75], [92, 75], [101, 72]], 2.5);
    add([[40, 84], [50, 84], [60, 84], [70, 84], [80, 84]], 2.6);
    add([[42, 93], [52, 93], [68, 93], [78, 93]], 2.5);
    add([[42, 102], [78, 102]], 2.7);
  } else {
    // Guardian: bold faceted shield silhouette framing a dense verification diamond core
    add([[60, 12], [50, 17], [70, 17]], 2.7);
    add([[36, 23], [46, 23], [60, 23], [74, 23], [84, 23]], 2.7);
    add([[28, 32], [38, 32], [49, 32], [60, 32], [71, 32], [82, 32], [92, 32]], 2.7);
    add([[28, 41], [38, 41], [52, 41], [68, 41], [82, 41], [92, 41]], 2.7);
    add([[28, 50], [38, 50], [48, 50], [60, 50], [72, 50], [82, 50], [92, 50]], 2.8);
    add([[30, 59], [40, 59], [52, 59], [68, 59], [80, 59], [90, 59]], 2.7);
    add([[33, 68], [43, 68], [60, 68], [77, 68], [87, 68]], 2.6);
    add([[38, 77], [48, 77], [60, 77], [72, 77], [82, 77]], 2.6);
    add([[44, 86], [53, 86], [67, 86], [76, 86]], 2.5);
    add([[51, 94], [60, 94], [69, 94]], 2.6);
    add([[60, 103]], 3.2);
  }
  return dots;
}

const stageMeta = [
  { stage: 'Explorer', role: 'Property-Based Discovery', cls: 'loop-explorer' },
  { stage: 'Reproduction', role: 'Deterministic 3x Replay', cls: 'loop-reproduction' },
  { stage: 'Repair', role: 'Restricted Isolated Repair', cls: 'loop-repair' },
  { stage: 'Guardian', role: 'Independent Verification', cls: 'loop-guardian' },
];

function stateTextFor(stageInfo) {
  if (!stageInfo) return 'NOT STARTED';
  switch (stageInfo.state) {
    case 'active':
      if (stageInfo.phase === 'decision-requested') return 'ACTIVE · DECISION PENDING';
      if (stageInfo.phase === 'decision-validated') return 'ACTIVE · DECISION VALIDATED';
      if (stageInfo.phase === 'capability-executing') return 'ACTIVE · CAPABILITY EXECUTING';
      if (stageInfo.phase === 'capability-completed' || stageInfo.phase === 'ack-requested') return 'ACTIVE · ACK PENDING';
      return 'ACTIVE · IN PROGRESS';
    case 'completed':
      return '✓ COMPLETED';
    case 'blocked':
      return '■ BLOCKED';
    case 'interrupted':
      return '▲ INTERRUPTED';
    case 'unknown':
      return '? UNKNOWN';
    default:
      return 'NOT STARTED';
  }
}

export function createAgentLoopWidget(container, compact = false) {
  container.replaceChildren();
  const stageGrid = document.createElement('div');
  stageGrid.className = `loop-stage${compact ? ' is-compact' : ''}`;

  // Continuous rectangular clockwise dotted circuit sitting directly under the 4 corner cards
  const circuitSvg = svgEl('svg', {
    class: 'circuit-svg',
    viewBox: '0 0 800 440',
    preserveAspectRatio: 'none',
    'aria-hidden': 'true',
  });

  // Top edge (Explorer -> Reproduction)
  const segTop = svgEl('path', {
    d: 'M 155 100 L 645 100',
    class: 'circuit-seg circuit-top',
  });
  const arrTop = svgEl('polygon', { points: '408,100 394,92 394,108', class: 'circuit-arrow circuit-top' });

  // Right edge with rounded corner drops (Reproduction -> Repair)
  const segRight = svgEl('path', {
    d: 'M 645 100 Q 675 100 675 130 L 675 310 Q 675 340 645 340',
    class: 'circuit-seg circuit-right',
  });
  const arrRight = svgEl('polygon', { points: '675,228 667,214 683,214', class: 'circuit-arrow circuit-right' });

  // Bottom edge (Repair -> Guardian)
  const segBottom = svgEl('path', {
    d: 'M 645 340 L 155 340',
    class: 'circuit-seg circuit-bottom',
  });
  const arrBottom = svgEl('polygon', { points: '392,340 406,332 406,348', class: 'circuit-arrow circuit-bottom' });

  // Left return edge (Guardian -> Explorer next scheduled slot ONLY, visually gated)
  const segLeft = svgEl('path', {
    d: 'M 155 340 Q 125 340 125 310 L 125 130 Q 125 100 155 100',
    class: 'circuit-seg circuit-left is-gated',
  });
  const arrLeft = svgEl('polygon', { points: '125,212 117,226 133,226', class: 'circuit-arrow circuit-left is-gated' });

  circuitSvg.append(segTop, segRight, segBottom, segLeft, arrTop, arrRight, arrBottom, arrLeft);
  stageGrid.appendChild(circuitSvg);

  const labelTop = document.createElement('div');
  labelTop.className = 'circuit-label circuit-label-top mono';
  labelTop.textContent = 'E → R · VERIFIED HANDOFF';

  const labelRight = document.createElement('div');
  labelRight.className = 'circuit-label circuit-label-right mono';
  labelRight.textContent = 'R → P';

  const labelBottom = document.createElement('div');
  labelBottom.className = 'circuit-label circuit-label-bottom mono';
  labelBottom.textContent = 'P → G · CANDIDATE CHECK';

  const labelLeft = document.createElement('div');
  labelLeft.className = 'circuit-label circuit-label-left mono';
  labelLeft.textContent = 'NEXT SLOT (GATED)';

  const cardNodes = new Map();
  for (const meta of stageMeta) {
    const card = document.createElement('div');
    card.className = `agent-card ${meta.cls}`;
    card.setAttribute('data-stage', meta.stage);

    const figure = document.createElement('div');
    figure.className = 'agent-figure';
    const svg = svgEl('svg', {
      viewBox: '0 0 120 120',
      class: 'agent-svg',
      role: 'img',
      'aria-label': `${meta.stage} specialist`,
    });
    svg.appendChild(svgEl('circle', { cx: 60, cy: 60, r: 56, class: 'agent-perimeter' }));
    svg.appendChild(svgEl('circle', { cx: 60, cy: 60, r: 51, class: 'agent-ring' }));
    for (const d of buildBotDots(meta.stage)) {
      svg.appendChild(svgEl('circle', { cx: d.cx, cy: d.cy, r: d.r, class: 'agent-dot' }));
    }
    figure.appendChild(svg);

    const name = document.createElement('div');
    name.className = 'agent-name';
    name.textContent = meta.stage;

    const role = document.createElement('div');
    role.className = 'agent-role';
    role.textContent = meta.role;

    const pill = document.createElement('div');
    pill.className = 'agent-state-pill';
    pill.textContent = 'NOT STARTED';

    card.append(figure, name, role, pill);
    stageGrid.appendChild(card);
    cardNodes.set(meta.stage, { card, svg, pill });
  }

  const core = document.createElement('div');
  core.className = 'loop-core';
  const coreTitle = document.createElement('div');
  coreTitle.className = 'loop-core-title';
  coreTitle.textContent = 'EXECUTION CORE';
  const coreRun = document.createElement('div');
  coreRun.className = 'loop-core-run';
  coreRun.textContent = 'No selection';
  const coreMode = document.createElement('div');
  coreMode.className = 'loop-core-mode mono';
  coreMode.textContent = 'IDLE';
  core.append(coreTitle, coreRun, coreMode);

  stageGrid.append(labelTop, labelRight, labelBottom, labelLeft, core);
  container.appendChild(stageGrid);

  const segments = {
    top: [segTop, arrTop],
    right: [segRight, arrRight],
    bottom: [segBottom, arrBottom],
    left: [segLeft, arrLeft],
  };

  let prevRunId = null;
  let prevActiveStage = null;

  function setSegState(list, cls, on) {
    for (const el of list) el.classList.toggle(cls, on);
  }

  function pulseSeg(list) {
    for (const el of list) {
      el.classList.remove('is-pulsing');
      void el.getBoundingClientRect();
      el.classList.add('is-pulsing');
    }
  }

  function update(runDetail, activeRunId, stale = false) {
    const runId = runDetail?.run ?? null;
    const isLiveRun = Boolean(runDetail && activeRunId && runDetail.run === activeRunId && runDetail.verdict === 'RUNNING');
    coreRun.textContent = runId ?? 'No selection';
    if (!runDetail) {
      coreMode.textContent = 'NO EXECUTION';
    } else if (stale) {
      coreMode.textContent = `STALE · ${runDetail.verdict}`;
    } else if (isLiveRun) {
      coreMode.textContent = `${runDetail.mode === 'SIMULATED' ? 'SIMULATED ACTIVE' : 'LIVE ACTIVE'} · ${runDetail.activeStage ?? ''}`;
    } else {
      coreMode.textContent = `${runDetail.mode === 'SIMULATED' ? 'SIMULATED' : 'HISTORICAL'} · ${runDetail.verdict}`;
    }

    const stageMap = new Map((runDetail?.stages ?? []).map(s => [s.stage, s]));
    for (const meta of stageMeta) {
      const node = cardNodes.get(meta.stage);
      const info = stageMap.get(meta.stage);
      const visualState = info?.state ?? 'pending';
      node.card.classList.remove('is-active', 'is-completed', 'is-blocked', 'is-interrupted', 'is-unknown', 'is-pending');
      node.card.classList.add(`is-${visualState}`);
      const label = stateTextFor(info);
      node.pill.textContent = label;
      node.svg.setAttribute('aria-label', `${meta.stage} specialist: ${label}`);
    }

    const doneSet = new Set(runDetail?.completed ?? []);
    const activeStage = isLiveRun ? runDetail?.activeStage ?? null : null;

    setSegState(segments.top, 'is-done', doneSet.has('Explorer'));
    setSegState(segments.right, 'is-done', doneSet.has('Reproduction'));
    setSegState(segments.bottom, 'is-done', doneSet.has('Repair'));

    setSegState(segments.top, 'is-active-seg', activeStage === 'Reproduction');
    setSegState(segments.right, 'is-active-seg', activeStage === 'Repair');
    setSegState(segments.bottom, 'is-active-seg', activeStage === 'Guardian');

    if (prevRunId === runId && activeStage && prevActiveStage && activeStage !== prevActiveStage) {
      if (prevActiveStage === 'Explorer' && activeStage === 'Reproduction') pulseSeg(segments.top);
      else if (prevActiveStage === 'Reproduction' && activeStage === 'Repair') pulseSeg(segments.right);
      else if (prevActiveStage === 'Repair' && activeStage === 'Guardian') pulseSeg(segments.bottom);
    }
    prevRunId = runId;
    prevActiveStage = activeStage;
  }

  return { update };
}
