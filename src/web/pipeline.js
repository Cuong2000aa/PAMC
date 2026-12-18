// PAMC Mission Execution Workspace Module
window.__pamcPipelineTabByMission = window.__pamcPipelineTabByMission || {};
window.selectPipelineTab = function (missionId, tabKey) {
  window.__pamcPipelineTabByMission[missionId] = tabKey;
  if (typeof renderCurrentScreen === 'function') renderCurrentScreen();
};

window.renderExecutionPipelinePanel = function ({ m, missionTasks, state, escapeHtml, displayAgentName }) {
  window.__pamcSelectedStageByMission = window.__pamcSelectedStageByMission || {};

  const mStatusUpper = String(m.status || 'DRAFT').toUpperCase();
  const isMissionCompleted = mStatusUpper === 'COMPLETED' || mStatusUpper === 'DELIVERED';
  const hasDeliveryEvidence = Boolean(m.deliveryUrl || m.prNumber || mStatusUpper === 'DELIVERED');
  const isFullyCompleted = isMissionCompleted && hasDeliveryEvidence;
  const awaitingPushGate = isMissionCompleted && !hasDeliveryEvidence;

  const defaultStages = [
    { key: 'PLAN', label: 'Plan', icon: 'fa-compass-drafting', match: t => /phase 1\b|architecture|plan/i.test(t.title || '') },
    { key: 'CODE', label: 'Code', icon: 'fa-code', match: t => /phase 2[a-z0-9]*|implementation/i.test(t.title || '') },
    { key: 'QA', label: 'QA', icon: 'fa-shield-halved', match: t => /phase 3|\bqa\b|verification|\btest/i.test(t.title || '') },
    { key: 'REVIEW', label: 'Review', icon: 'fa-magnifying-glass-chart', match: t => /code review|\breview\b/i.test(t.title || '') },
    { key: 'DELIVER', label: 'Push + MR', icon: 'fa-code-pull-request', match: t => /phase 4|delivery|push|merge/i.test(t.title || '') },
    { key: 'COMPLETE', label: 'Complete', icon: 'fa-flag-checkered', match: () => false }
  ];
  const dbTask = missionTasks.find(t => /phase 1b|database/i.test(t.title || ''));
  if (dbTask) {
    defaultStages.splice(1, 0, { key: 'DB', label: 'DB Inspect', icon: 'fa-database', match: t => /phase 1b|database/i.test(t.title || '') });
  }

  const unmatchedTasks = missionTasks.filter(t => !defaultStages.some(st => st.match(t)));
  const fallbackSoloTask = unmatchedTasks[0] || missionTasks[missionTasks.length - 1] || null;
  const stageItems = defaultStages.map((st) => {
    if (st.key === 'COMPLETE') {
      const rawStatus = isFullyCompleted ? 'DONE' : (mStatusUpper === 'FAILED' ? 'FAILED' : 'NOT_STARTED');
      return { ...st, t: isFullyCompleted ? fallbackSoloTask : null, rawStatus };
    }
    const matchedList = missionTasks.filter(st.match);
    let matched = matchedList[0] || null;
    if (!matched && st.key === 'CODE' && unmatchedTasks.length > 0) {
      matched = unmatchedTasks[0];
    }
    if (st.key === 'DELIVER') {
      const rawStatus = hasDeliveryEvidence
        ? 'DONE'
        : awaitingPushGate
          ? 'WAITING_APPROVAL'
          : (matched ? String(matched.status || 'PLANNED').toUpperCase() : 'NOT_STARTED');
      return { ...st, t: matched, matchedList, rawStatus };
    }
    let rawStatus = 'NOT_STARTED';
    if (matchedList.length > 1) {
      const statuses = matchedList.map(mt => String(mt.status || 'PLANNED').toUpperCase());
      if (statuses.some(s => ['FAILED', 'REJECTED', 'TIMED_OUT'].includes(s))) rawStatus = 'FAILED';
      else if (statuses.some(s => ['WAITING_FOR_HUMAN', 'WAITING_APPROVAL'].includes(s))) rawStatus = 'WAITING_APPROVAL';
      else if (statuses.some(s => ['RUNNING', 'IN_PROGRESS', 'ASSIGNED', 'DISPATCHING', 'VERIFYING', 'REVIEW', 'REVIEWING'].includes(s))) rawStatus = 'RUNNING';
      else if (statuses.every(s => ['DONE', 'APPROVED', 'DELIVERED'].includes(s))) rawStatus = 'DONE';
      else rawStatus = statuses[0] || 'NOT_STARTED';
    } else {
      rawStatus = matched ? String(matched.status || 'PLANNED').toUpperCase() : 'NOT_STARTED';
    }
    if (!matched && isMissionCompleted) rawStatus = 'DONE';
    return { ...st, t: matched, matchedList, rawStatus };
  });

  const normalizeExecState = (raw) => {
    if (['DONE', 'APPROVED', 'DELIVERED', 'COMPLETED'].includes(raw)) return 'COMPLETED';
    if (['RUNNING', 'IN_PROGRESS', 'ASSIGNED', 'DISPATCHING', 'VERIFYING', 'REVIEW', 'REVIEWING'].includes(raw)) return 'RUNNING';
    if (['WAITING_FOR_HUMAN', 'WAITING_APPROVAL'].includes(raw)) return 'WAITING_APPROVAL';
    if (['FAILED', 'REJECTED', 'TIMED_OUT'].includes(raw)) return 'FAILED';
    if (['BLOCKED', 'CANCELLED'].includes(raw)) return 'BLOCKED';
    return 'NOT_STARTED';
  };

  // Explicit semantic stage palette (Plan=green, Code=blue, QA=indigo, Review=violet, Push+MR=teal, Complete=green)
  const STAGE_THEME = {
    PLAN: {
      card: 'bg-[#ECFDF5] dark:bg-emerald-950/35 border-[#6EE7B7] dark:border-emerald-700',
      iconBox: 'bg-[#D1FAE5] text-[#047857] dark:bg-emerald-900/60 dark:text-emerald-300',
      dot: 'bg-[#10B981]',
      edge: 'bg-[#10B981]/80',
      ring: 'ring-[#10B981]/50',
      role: 'BA · Architect'
    },
    DB: {
      card: 'bg-[#ECFEFF] dark:bg-cyan-950/35 border-[#67E8F9] dark:border-cyan-700',
      iconBox: 'bg-[#CFFAFE] text-[#0E7490] dark:bg-cyan-900/60 dark:text-cyan-300',
      dot: 'bg-[#06B6D4]',
      edge: 'bg-[#06B6D4]/80',
      ring: 'ring-[#06B6D4]/50',
      role: 'DBA · Schema'
    },
    CODE: {
      card: 'bg-[#EFF6FF] dark:bg-blue-950/35 border-[#93C5FD] dark:border-blue-700',
      iconBox: 'bg-[#DBEAFE] text-[#1D4ED8] dark:bg-blue-900/60 dark:text-blue-300',
      dot: 'bg-[#3B82F6]',
      edge: 'bg-[#3B82F6]/80',
      ring: 'ring-[#3B82F6]/50',
      role: 'Dev · Scope'
    },
    QA: {
      card: 'bg-[#EEF2FF] dark:bg-indigo-950/35 border-[#A5B4FC] dark:border-indigo-700',
      iconBox: 'bg-[#E0E7FF] text-[#4338CA] dark:bg-indigo-900/60 dark:text-indigo-300',
      dot: 'bg-[#6366F1]',
      edge: 'bg-[#6366F1]/80',
      ring: 'ring-[#6366F1]/50',
      role: 'QC · Verify'
    },
    REVIEW: {
      card: 'bg-[#F5F3FF] dark:bg-violet-950/35 border-[#C4B5FD] dark:border-violet-700',
      iconBox: 'bg-[#EDE9FE] text-[#6D28D9] dark:bg-violet-900/60 dark:text-violet-300',
      dot: 'bg-[#8B5CF6]',
      edge: 'bg-[#8B5CF6]/80',
      ring: 'ring-[#8B5CF6]/50',
      role: 'TechLead · Diff'
    },
    DELIVER: {
      card: 'bg-[#F0FDFA] dark:bg-teal-950/35 border-[#5EEAD4] dark:border-teal-700',
      iconBox: 'bg-[#CCFBF1] text-[#0F766E] dark:bg-teal-900/60 dark:text-teal-300',
      dot: 'bg-[#14B8A6]',
      edge: 'bg-[#14B8A6]/80',
      ring: 'ring-[#14B8A6]/50',
      role: 'Scoped Git'
    },
    COMPLETE: {
      card: 'bg-[#ECFDF5] dark:bg-emerald-950/35 border-[#6EE7B7] dark:border-emerald-700',
      iconBox: 'bg-[#D1FAE5] text-[#047857] dark:bg-emerald-900/60 dark:text-emerald-300',
      dot: 'bg-[#10B981]',
      edge: 'bg-[#10B981]/80',
      ring: 'ring-[#10B981]/50',
      role: 'Verified'
    }
  };

  const STATE_META = {
    NOT_STARTED: { text: 'PENDING', icon: '○', badgeBg: '#78716C' },
    RUNNING: { text: 'RUNNING', icon: '●', badgeBg: '#D97706' },
    COMPLETED: { text: 'COMPLETED', icon: '✓', badgeBg: '#059669' },
    WAITING_APPROVAL: { text: 'WAITING', icon: '⏳', badgeBg: '#7E22CE' },
    FAILED: { text: 'FAILED', icon: '!', badgeBg: '#DC2626' },
    BLOCKED: { text: 'BLOCKED', icon: '⊘', badgeBg: '#57534E' }
  };

  const projMap = (window.__pamcProjectedByMission && window.__pamcProjectedByMission[m.id]) || {};
  const nodes = stageItems.map((st, idx) => {
    const t = st.t;
    const execState = normalizeExecState(st.rawStatus);
    const proj = t && !t.assignedAgentId ? projMap[t.id] : null;
    const agent = t && t.assignedAgentId ? (state.agents || []).find(a => a.id === t.assignedAgentId) : null;
    const agentLabel = agent
      ? `${displayAgentName(agent.name)} (${agent.provider})`
      : (t?.assignedAgentId
        ? t.assignedAgentId
        : (proj ? `PAGBR Projected: ${proj.provider}` : (isMissionCompleted ? 'completed' : 'unassigned')));
    const shortAgent = agent ? agent.provider : (proj ? `~${proj.provider}` : (isMissionCompleted ? 'done' : 'auto'));
    const theme = STAGE_THEME[st.key] || STAGE_THEME.PLAN;
    const stateMeta = STATE_META[execState] || STATE_META.NOT_STARTED;
    return { ...st, idx, execState, agent, proj, agentLabel, shortAgent, theme, stateMeta };
  });

  if (!window.__pamcSelectedStageByMission[m.id] || !nodes.some(n => n.key === window.__pamcSelectedStageByMission[m.id])) {
    const activeNode = isFullyCompleted
      ? nodes[nodes.length - 1]
      : awaitingPushGate
        ? (nodes.find(n => n.key === 'DELIVER') || nodes[nodes.length - 1])
        : (nodes.find(n => n.execState === 'RUNNING' || n.execState === 'WAITING_APPROVAL' || n.execState === 'FAILED')
          || nodes.find(n => n.t)
          || nodes[0]);
    window.__pamcSelectedStageByMission[m.id] = activeNode.key;
  }
  const selectedKey = window.__pamcSelectedStageByMission[m.id];
  const selectedNode = nodes.find(n => n.key === selectedKey) || nodes[0];
  const completedStagesCount = nodes.filter(n => n.execState === 'COMPLETED').length;
  const progressPct = Math.round((completedStagesCount / Math.max(1, nodes.length)) * 100);

  const missionStartTs = missionTasks.map(t => t.startedAt).filter(Boolean).sort((a, b) => a - b)[0] || m.createdAt || null;
  const missionEndTs = isMissionCompleted ? (missionTasks.map(t => t.completedAt).filter(Boolean).sort((a, b) => b - a)[0] || Date.now()) : Date.now();
  const elapsedSec = missionStartTs ? Math.max(0, Math.round((missionEndTs - missionStartTs) / 1000)) : 0;
  const elapsedLabel = elapsedSec >= 60 ? `${Math.floor(elapsedSec / 60)}m ${elapsedSec % 60}s` : `${elapsedSec}s`;
  const fmtTs = (ts) => ts ? new Date(ts).toLocaleTimeString('vi-VN') : '—';

  const totalTokens = missionTasks.reduce((acc, t) => acc + (Number(t.tokensUsed) || 0), 0);
  const totalScopedFiles = new Set(missionTasks.flatMap(t => t.filesAffected || [])).size;

  const overallBadge = isFullyCompleted
    ? { text: '✓ WORKFLOW COMPLETED', cls: 'bg-emerald-600/15 text-emerald-800 dark:text-emerald-300 border-emerald-600/30' }
    : awaitingPushGate
      ? { text: '⏳ READY TO PUSH / MR', cls: 'bg-purple-600/15 text-purple-800 dark:text-purple-300 border-purple-600/30' }
      : mStatusUpper === 'RUNNING' || nodes.some(n => n.execState === 'RUNNING')
        ? { text: '● EXECUTING', cls: 'bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/30' }
        : mStatusUpper === 'WAITING_APPROVAL' || nodes.some(n => n.execState === 'WAITING_APPROVAL')
          ? { text: '⏳ WAITING APPROVAL', cls: 'bg-purple-600/15 text-purple-800 dark:text-purple-300 border-purple-600/30' }
          : mStatusUpper === 'FAILED' || nodes.some(n => n.execState === 'FAILED')
            ? { text: '! ATTENTION REQUIRED', cls: 'bg-rose-600/15 text-rose-800 dark:text-rose-300 border-rose-600/30' }
            : { text: '○ IDLE', cls: 'bg-stone-500/10 text-stone-700 dark:text-slate-300 border-stone-400/30' };

  // B. Connected Semantic Workflow Timeline
  const trackHtml = nodes.map((n, idx) => {
    const isSelected = n.key === selectedKey;
    const isRunningStage = n.execState === 'RUNNING';
    const isCompletedStage = n.execState === 'COMPLETED';
    const isWaitingStage = n.execState === 'WAITING_APPROVAL';
    const isFailedStage = n.execState === 'FAILED';
    const stagePulse = n.t && typeof state !== 'undefined' && state.pulsesByTask
      ? state.pulsesByTask[n.t.id]
      : null;
    const isLivePulse = Boolean(stagePulse && stagePulse.liveness === 'LIVE');
    const isDeadPulse = Boolean(
      isRunningStage && (!stagePulse || stagePulse.liveness === 'DEAD' || stagePulse.liveness === 'SILENT')
    );
    const next = nodes[idx + 1];
    const isRunningEdge = next && (isRunningStage || (isCompletedStage && next.execState === 'RUNNING'));
    const isCompletedEdge = next && isCompletedStage && !isRunningEdge;

    const connectorHtml = next ? `
      <div class="flex items-center w-3 sm:w-4 shrink-0" aria-hidden="true">
        ${(isCompletedEdge || isRunningEdge) ? `
          <div class="relative flex-1 h-[2.5px] rounded-full overflow-visible ${isRunningEdge ? 'bg-amber-400/60' : n.theme.edge}">
            <span class="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-2 h-2 rounded-full ${isRunningEdge ? 'bg-amber-500 animate-ping' : n.theme.dot}"></span>
            <span class="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-2 h-2 rounded-full ${isRunningEdge ? 'bg-amber-500' : n.theme.dot}"></span>
            ${isRunningEdge ? '<div class="pamc-beam-flow absolute inset-y-0 left-0 w-1/2 rounded-full bg-amber-500"></div>' : '<div class="pamc-flow-dot absolute top-0 left-0 w-2 h-full rounded-full bg-white/85"></div>'}
          </div>
        ` : `<div class="flex-1 border-t-2 border-dashed border-stone-300 dark:border-slate-700"></div>`}
      </div>
    ` : '';

    const durMs = n.t && n.t.startedAt && n.t.completedAt ? Math.max(1000, n.t.completedAt - n.t.startedAt) : 0;
    const durStr = durMs > 0 ? (durMs >= 60000 ? `${Math.round(durMs / 60000)}m` : `${Math.round(durMs / 1000)}s`) : '—';
    const roleLabel = n.key === 'CODE' && n.matchedList?.length > 1 ? `${n.matchedList.length}x Parallel` : n.theme.role;

    const cardSurface = isRunningStage
      ? 'bg-[#FFFBEB] dark:bg-amber-950/40 border-[#F59E0B] dark:border-amber-500 shadow-[0_0_24px_rgba(245,158,11,0.34)]'
      : isFailedStage
        ? 'bg-[#FFF1F2] dark:bg-rose-950/35 border-[#FDA4AF] dark:border-rose-500'
        : isWaitingStage
          ? 'bg-[#FAF5FF] dark:bg-purple-950/35 border-[#C084FC] dark:border-purple-500'
          : isCompletedStage
            ? n.theme.card
            : 'bg-[#F5F5F4] dark:bg-slate-900/70 border-[#E7E5E4] dark:border-slate-700 opacity-80';

    const iconSurface = isCompletedStage
      ? n.theme.iconBox
      : isRunningStage
        ? `${n.theme.iconBox} ring-2 ring-amber-400/60`
        : isFailedStage
          ? 'bg-rose-100 text-rose-700'
          : 'bg-white/80 dark:bg-slate-800 text-stone-500 dark:text-slate-400';

    const runningPill = isRunningStage
      ? (isLivePulse
        ? `<span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[8px] font-mono font-bold bg-[#FEF3C7] text-[#B45309] border border-[#FCD34D]">
        <span class="inline-flex items-end gap-[1.5px] h-2.5">
          <span class="pamc-wave-bar w-[2px] h-full bg-[#D97706] rounded-full" style="animation-delay:0s"></span>
          <span class="pamc-wave-bar w-[2px] h-full bg-[#D97706] rounded-full" style="animation-delay:0.2s"></span>
          <span class="pamc-wave-bar w-[2px] h-full bg-[#D97706] rounded-full" style="animation-delay:0.4s"></span>
        </span>
        LIVE
      </span>`
        : isDeadPulse
          ? `<span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[8px] font-mono font-bold bg-rose-100 text-rose-700 border border-rose-300">NO PULSE</span>`
          : `<span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[8px] font-mono font-bold bg-stone-200 text-stone-700 border border-stone-300">RUNNING</span>`)
      : '';

    return `
      <button type="button"
        onclick="selectPipelineStage('${m.id}', '${n.key}')"
        class="no-paper-btn pamc-stage-card ${isRunningStage ? 'pamc-stage-running flex-[1.35] min-w-[140px] p-3 scale-[1.02] z-10' : 'flex-1 min-w-[92px] p-2.5'} relative text-left rounded-2xl border-[1.5px] ${cardSurface} ${isSelected ? `ring-2 ${isRunningStage ? 'ring-amber-500/70' : n.theme.ring} -translate-y-0.5 shadow-md` : ''} cursor-pointer">
        ${isCompletedStage ? `
          <span class="absolute -top-2 -right-2 w-5 h-5 rounded-full ${n.theme.dot} text-white flex items-center justify-center text-[9px] shadow-sm border-2 border-paper dark:border-slate-900">
            <i class="fa-solid fa-check"></i>
          </span>
        ` : ''}
        <div class="flex items-center justify-between gap-1 mb-2">
          <span class="relative ${isRunningStage ? 'w-8 h-8 text-[13px]' : 'w-7 h-7 text-[11.5px]'} rounded-xl ${iconSurface} flex items-center justify-center shrink-0">
            ${isRunningStage ? '<span class="pamc-radar-ping absolute inset-0 rounded-xl bg-amber-400"></span>' : ''}
            <i class="fa-solid ${n.icon} relative z-10"></i>
          </span>
          ${runningPill || (isWaitingStage ? '<span class="px-1.5 py-0.5 rounded-full text-[8px] font-mono font-bold bg-purple-600 text-white">WAIT</span>' : isFailedStage ? '<span class="px-1.5 py-0.5 rounded-full text-[8px] font-mono font-bold bg-rose-600 text-white">FAIL</span>' : '')}
        </div>
        <div class="${isRunningStage ? 'text-[13.5px]' : 'text-[12.5px]'} font-bold text-ink dark:text-white truncate">${escapeHtml(n.label)}</div>
        <div class="text-[10px] font-mono text-muted/90 dark:text-slate-400 truncate mt-0.5">${escapeHtml(roleLabel)}</div>
        <div class="flex items-center justify-between gap-1 text-[10px] font-mono text-muted dark:text-slate-400 mt-1.5 pt-1 border-t border-black/5 dark:border-white/5">
          <span class="truncate">${escapeHtml(n.shortAgent)}</span>
          <span class="shrink-0 inline-flex items-center gap-1"><i class="fa-regular fa-clock text-[8.5px] opacity-75"></i>${durStr}</span>
        </div>
        ${isRunningStage ? '<div class="mt-2 h-1.5 w-full rounded-full bg-[#FDE68A] dark:bg-slate-800 overflow-hidden"><div class="pamc-shimmer-bar h-full w-1/2 rounded-full bg-gradient-to-r from-[#F59E0B] to-[#EA580C]"></div></div>' : ''}
      </button>
      ${connectorHtml}
    `;
  }).join('');

  // C. Structured Agent Activity Visualization & D. Quality/Intelligence Inspector
  const selTask = selectedNode.t;
  const rawLogs = selTask && Array.isArray(selTask.executionLogs) ? selTask.executionLogs : [];
  const activeTab = window.__pamcPipelineTabByMission[m.id] || 'activity';
  const activePulse = selTask && state.pulsesByTask ? state.pulsesByTask[selTask.id] : null;

  // Group repetitive state transitions and surface meaningful agent operations
  const structuredEvents = [];
  const transitionSteps = [];
  let autoReviewMeta = null;
  const artifactUrls = [];
  const loadedSkills = [];

  for (const l of rawLogs) {
    const msg = String(l.message || '');
    if (l?.metadata?.type === 'AUTO_REVIEW') autoReviewMeta = l.metadata;
    if (l?.metadata?.type === 'ARTIFACT_EVIDENCE' && Array.isArray(l.metadata.artifacts)) {
      for (const a of l.metadata.artifacts) artifactUrls.push(a);
    }
    const mPack = msg.match(/Role packs active:\s*([^;]+)/i);
    if (mPack) {
      mPack[1].split(',').map(s => s.trim()).filter(Boolean).forEach(s => { if (!loadedSkills.includes(s)) loadedSkills.push(s); });
    }

    const transMatch = msg.match(/Task transitioned from\s+([A-Z_]+)\s+to\s+([A-Z_]+)/i);
    if (transMatch) {
      transitionSteps.push({ ts: l.timestamp, from: transMatch[1], to: transMatch[2] });
      continue;
    }

    let kind = 'Operation';
    let evIcon = 'fa-terminal';
    let evCls = 'bg-stone-100 text-stone-700 dark:bg-slate-800 dark:text-slate-300';
    if (mPack) {
      kind = 'Skills Loaded';
      evIcon = 'fa-wand-magic-sparkles';
      evCls = 'bg-indigo-100 text-indigo-700 dark:bg-indigo-900/50 dark:text-indigo-300';
    } else if (/brief|memory|rules|handoff/i.test(msg)) {
      kind = 'Context Bound';
      evIcon = 'fa-book-open';
      evCls = 'bg-teal-100 text-teal-700 dark:bg-teal-900/50 dark:text-teal-300';
    } else if (/auto-review|review verdict/i.test(msg)) {
      kind = 'Review';
      evIcon = 'fa-magnifying-glass-chart';
      evCls = 'bg-violet-100 text-violet-700 dark:bg-violet-900/50 dark:text-violet-300';
    } else if (/artifact|synced.*evidence/i.test(msg)) {
      kind = 'Artifact';
      evIcon = 'fa-cloud-arrow-up';
      evCls = 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-300';
    } else if (/pagbr|dispatch|assigned|started/i.test(msg)) {
      kind = 'Agent Dispatch';
      evIcon = 'fa-route';
      evCls = 'bg-blue-100 text-blue-700 dark:bg-blue-900/50 dark:text-blue-300';
    } else if (l.level === 'ERROR' || /fail|error|violation/i.test(msg)) {
      kind = 'Error';
      evIcon = 'fa-triangle-exclamation';
      evCls = 'bg-rose-100 text-rose-700 dark:bg-rose-900/50 dark:text-rose-300';
    }
    structuredEvents.push({ ts: l.timestamp, kind, evIcon, evCls, message: msg, level: l.level });
  }

  if (selectedNode.agent && Array.isArray(selectedNode.agent.capabilities)) {
    selectedNode.agent.capabilities.slice(0, 4).forEach(c => {
      const lbl = String(c).toLowerCase();
      if (!loadedSkills.includes(lbl)) loadedSkills.push(lbl);
    });
  }

  const hasLogMatch = (re) => rawLogs.some(l => re.test(String(l.message || '')));
  const hasErrMatch = (re) => rawLogs.some(l => l.level === 'ERROR' && re.test(String(l.message || '')));
  const isTaskDone = selectedNode.execState === 'COMPLETED';
  const isTaskRunning = selectedNode.execState === 'RUNNING';
  const lintStatus = hasErrMatch(/lint|analyze/i) ? 'FAIL' : (isTaskDone || hasLogMatch(/lint.*pass|analyze.*pass|0 errors/i)) ? 'PASS' : isTaskRunning ? 'RUN' : 'PENDING';
  const secStatus = hasErrMatch(/secret|scope|violation/i) ? 'FAIL' : (isTaskDone || autoReviewMeta?.verdict === 'APPROVED' || hasLogMatch(/secret.*pass/i)) ? 'PASS' : isTaskRunning ? 'RUN' : 'PENDING';
  const testStatus = hasErrMatch(/test|fail|reject/i) ? 'FAIL' : (isTaskDone || hasLogMatch(/test.*pass|quality.*pass|verified/i)) ? 'PASS' : isTaskRunning ? 'RUN' : 'PENDING';
  const verPassedCount = [lintStatus, secStatus, testStatus].filter(s => s === 'PASS').length;

  const selDurMs = selTask && selTask.startedAt && selTask.completedAt ? Math.max(1000, selTask.completedAt - selTask.startedAt) : 0;
  const selDurStr = selDurMs > 0 ? (selDurMs >= 60000 ? `${Math.round(selDurMs / 60000)}m` : `${Math.round(selDurMs / 1000)}s`) : '—';

  const tabBtn = (key, icon, label) => {
    const active = activeTab === key;
    return `<button type="button" onclick="selectPipelineTab('${m.id}', '${key}')" class="no-paper-btn inline-flex items-center gap-1.5 px-3 py-1.5 text-[11.5px] font-medium border-b-2 transition-colors ${active ? 'border-ink dark:border-brand-400 text-ink dark:text-white font-semibold' : 'border-transparent text-muted hover:text-ink dark:hover:text-slate-200'}"><i class="fa-solid ${icon} text-[10.5px]"></i> ${label}</button>`;
  };

  const recentEvents = structuredEvents.slice(-8).reverse();
  const transitionSummary = transitionSteps.length > 0
    ? `${transitionSteps[0].from} → ${transitionSteps.map(s => s.to).join(' → ')}`
    : '';

  const tabBodyHtml = !selTask ? `
    <div class="text-[11.5px] text-muted font-mono py-4">Chưa có task thực thi cho bước này (${escapeHtml(selectedNode.stateMeta.text)}).</div>
  ` : activeTab === 'artifacts' ? `
    <div class="space-y-3 py-1">
      ${artifactUrls.length > 0 ? `
        <div class="space-y-1.5">
          <div class="text-[10px] font-mono uppercase tracking-wider text-muted">Cloudflare R2 / Evidence Links</div>
          ${artifactUrls.map(a => `
            <a href="${escapeHtml(a.url)}" target="_blank" rel="noopener" class="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-[11px] font-mono text-emerald-900 dark:text-emerald-200 hover:underline">
              <span class="truncate"><i class="fa-solid fa-cloud-arrow-up mr-1.5"></i>${escapeHtml(a.key)}</span>
              <span class="shrink-0 text-[10px]">Mở R2 &nearr;</span>
            </a>
          `).join('')}
        </div>
      ` : ''}
      ${(selTask.filesAffected && selTask.filesAffected.length) ? `
        <div>
          <div class="text-[10px] font-mono uppercase tracking-wider text-muted mb-1.5">Scoped Files (${selTask.filesAffected.length})</div>
          <div class="flex flex-wrap gap-1.5">
            ${selTask.filesAffected.map(f => `<code class="px-2 py-1 rounded-lg bg-paper-2 dark:bg-slate-800 text-[10.5px] font-mono text-ink dark:text-slate-300">${escapeHtml(f)}</code>`).join('')}
          </div>
        </div>
      ` : '<div class="text-[11px] text-muted font-mono">Chưa có file artifact nào được gắn cho bước này.</div>'}
    </div>
  ` : activeTab === 'verification' ? `
    <div class="space-y-2.5 py-1 text-[11.5px]">
      ${autoReviewMeta ? `
        <div class="p-3 rounded-xl bg-violet-50/60 dark:bg-violet-950/30 border border-violet-200 dark:border-violet-800 space-y-1">
          <div class="font-semibold text-violet-900 dark:text-violet-200">Auto-Review Verdict: ${escapeHtml(String(autoReviewMeta.verdict || 'N/A'))}</div>
          ${Array.isArray(autoReviewMeta.reasons) && autoReviewMeta.reasons.length ? `<div class="text-[11px] font-mono text-violet-800/80 dark:text-violet-300">${autoReviewMeta.reasons.map(r => escapeHtml(r)).join(' · ')}</div>` : ''}
        </div>
      ` : ''}
      ${selTask.resolutionSummary ? `<div class="p-3 rounded-xl bg-paper-2/50 dark:bg-slate-800/50 text-ink dark:text-slate-200 whitespace-pre-wrap">${escapeHtml(String(selTask.resolutionSummary).slice(0, 700))}</div>` : '<div class="text-muted font-mono">Đang chờ kết quả verification...</div>'}
    </div>
  ` : activeTab === 'context' ? `
    <div class="space-y-2 py-1">
      <div class="p-3 rounded-xl bg-paper-2/40 dark:bg-slate-800/40 text-[11.5px] text-ink/85 dark:text-slate-200 whitespace-pre-wrap max-h-56 overflow-y-auto">${escapeHtml(String(selTask.description || '—').slice(0, 1500))}</div>
      ${Array.isArray(selTask.acceptanceCriteria) && selTask.acceptanceCriteria.length ? `
        <div class="text-[11px] space-y-1">
          <div class="text-[10px] font-mono uppercase text-muted">Acceptance Criteria</div>
          ${selTask.acceptanceCriteria.map(ac => `<div class="text-ink/80 dark:text-slate-300">&bull; ${escapeHtml(ac)}</div>`).join('')}
        </div>
      ` : ''}
    </div>
  ` : `
    <div class="space-y-2 py-1">
      ${activePulse?.phase ? `
        <div class="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-[11px] font-mono text-amber-900 dark:text-amber-200">
          <span class="flex items-center gap-2"><i class="fa-solid fa-spinner fa-spin"></i> Active: ${escapeHtml(activePulse.phase)}${activePulse.detail ? ` — ${escapeHtml(activePulse.detail)}` : ''}</span>
          <span class="text-[10px] opacity-80">Live</span>
        </div>
      ` : ''}
      ${recentEvents.length > 0 ? recentEvents.map((ev, i) => `
        <div class="pamc-event-item flex items-start justify-between gap-2.5 px-3 py-2 rounded-xl bg-paper-muted/55 dark:bg-slate-950/55 border border-black/5 dark:border-white/5 text-[11px]" style="animation-delay:${i * 25}ms">
          <div class="flex items-start gap-2.5 min-w-0">
            <span class="w-6 h-6 rounded-lg ${ev.evCls} flex items-center justify-center text-[10px] shrink-0 mt-0.5">
              <i class="fa-solid ${ev.evIcon}"></i>
            </span>
            <div class="min-w-0">
              <div class="flex items-center gap-2">
                <span class="font-semibold text-ink dark:text-white">${escapeHtml(ev.kind)}</span>
                <span class="text-[10px] font-mono text-muted">${fmtTs(ev.ts)}</span>
              </div>
              <div class="font-mono text-[10.5px] text-ink/80 dark:text-slate-300 break-words mt-0.5">${escapeHtml(ev.message.slice(0, 190))}</div>
            </div>
          </div>
        </div>
      `).join('') : '<div class="text-[11px] text-muted font-mono py-2">Chưa có sự kiện thực thi.</div>'}
      ${transitionSummary ? `
        <div class="px-3 py-1.5 rounded-lg bg-paper-2/50 dark:bg-slate-800/40 text-[10px] font-mono text-muted flex items-center justify-between gap-2">
          <span class="truncate"><i class="fa-solid fa-code-commit mr-1.5"></i>Lifecycle (${transitionSteps.length}): ${escapeHtml(transitionSummary)}</span>
        </div>
      ` : ''}
      ${selTask.resolutionSummary ? `
        <div class="p-3 rounded-xl bg-paper-2/55 dark:bg-slate-800/45 border border-line/60 dark:border-slate-700 text-[11.5px] text-ink/90 dark:text-slate-200 whitespace-pre-wrap leading-relaxed max-h-40 overflow-y-auto">
          <span class="font-mono text-[9.5px] uppercase tracking-wider text-muted block mb-1">Output Preview</span>
          ${escapeHtml(String(selTask.resolutionSummary).slice(0, 420))}
        </div>
      ` : ''}
    </div>
  `;

  const renderVerRow = (label, st) => {
    const icon = st === 'PASS' ? 'fa-circle-check text-emerald-600' : st === 'FAIL' ? 'fa-circle-xmark text-rose-600' : st === 'RUN' ? 'fa-spinner fa-spin text-amber-500' : 'fa-regular fa-circle text-muted';
    const txt = st === 'PASS' ? 'Passed' : st === 'FAIL' ? 'Failed' : st === 'RUN' ? 'Running' : 'Pending';
    const cls = st === 'PASS' ? 'text-emerald-600' : st === 'FAIL' ? 'text-rose-600' : st === 'RUN' ? 'text-amber-600' : 'text-muted';
    return `<div class="flex items-center justify-between"><span class="flex items-center gap-2 text-ink dark:text-slate-200"><i class="fa-solid ${icon}"></i> ${label}</span><span class="font-mono ${cls}">${txt}</span></div>`;
  };

  return `
    <!-- A. Mission Overview -->
    <div class="pamc-pipeline-box p-3.5 rounded-2xl bg-surface/95 dark:bg-slate-900/90 border border-line dark:border-slate-700 space-y-2.5 shadow-sm">
      <div class="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-muted">
        <div class="flex flex-wrap items-center gap-2">
          <span class="px-2 py-0.5 rounded-md bg-paper-2 dark:bg-slate-800 text-ink dark:text-slate-200 font-semibold">${escapeHtml(String(m.id).slice(0, 14))}</span>
          <span class="text-sm font-bold font-sans text-ink dark:text-white">${completedStagesCount} / ${nodes.length} Stages</span>
          <span class="px-2.5 py-0.5 rounded-full border text-[10px] font-semibold ${overallBadge.cls}">${overallBadge.text}</span>
        </div>
        <div class="flex flex-wrap items-center gap-3">
          ${missionStartTs ? `<span><i class="fa-regular fa-clock mr-1"></i>Started ${fmtTs(missionStartTs)}</span>` : ''}
          <span>Elapsed ${elapsedLabel}</span>
          <span>Files ${totalScopedFiles}</span>
          ${totalTokens > 0 ? `<span>${totalTokens.toLocaleString()} tok</span>` : ''}
          <span class="text-xs font-bold text-ink dark:text-white">${progressPct}%</span>
        </div>
      </div>
      <div class="h-2 w-full rounded-full bg-stone-200/80 dark:bg-slate-800 overflow-hidden">
        <div class="h-full rounded-full transition-all duration-500 ${isFullyCompleted ? 'bg-[#10B981]' : nodes.some(n => n.execState === 'RUNNING') ? 'bg-gradient-to-r from-[#10B981] to-[#F59E0B]' : 'bg-sage'}" style="width:${progressPct}%"></div>
      </div>
    </div>

    <!-- B. Connected Semantic Workflow Timeline -->
    <div class="w-full overflow-x-auto pt-2 pb-1">
      <div class="flex items-center w-full min-w-[580px] md:min-w-0 px-1">
        ${trackHtml}
      </div>
    </div>

    <!-- C. Live Agent Workspace (Left) + D. Quality & Intelligence Inspector (Right) -->
    <div class="grid grid-cols-1 lg:grid-cols-12 gap-3.5 items-start">
      <div class="pamc-pipeline-box lg:col-span-8 p-4 rounded-2xl bg-surface/95 dark:bg-slate-900 border border-line dark:border-slate-700 space-y-3 text-xs shadow-sm">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-3 min-w-0">
            <span class="w-9 h-9 rounded-xl ${selectedNode.theme.iconBox} flex items-center justify-center text-sm shrink-0">
              <i class="fa-solid ${selectedNode.icon}"></i>
            </span>
            <div class="min-w-0">
              <div class="font-bold text-sm text-ink dark:text-white truncate">${escapeHtml(selectedNode.label)} &mdash; ${escapeHtml(selTask ? selTask.title : selectedNode.stateMeta.text)}</div>
              <div class="text-[10.5px] font-mono text-muted flex flex-wrap items-center gap-2 mt-0.5">
                <span>${escapeHtml(selectedNode.agentLabel)}</span>
                <span>&middot;</span>
                <span>${escapeHtml(selTask?.requiredRole || selectedNode.theme.role)}</span>
                <span>&middot;</span>
                <span>${selDurStr}</span>
              </div>
            </div>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <span class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10px] font-mono font-semibold ${selectedNode.execState === 'RUNNING' ? 'bg-amber-50 text-amber-800 border border-amber-200' : 'bg-paper-2 dark:bg-slate-800 text-ink dark:text-slate-200'}">
              <span class="w-1.5 h-1.5 rounded-full ${selectedNode.execState === 'RUNNING' ? 'bg-amber-500 animate-ping' : selectedNode.theme.dot}"></span>
              ${selectedNode.execState === 'RUNNING' ? 'Live' : escapeHtml(selectedNode.stateMeta.text)}
            </span>
            ${selectedNode.key === 'DELIVER' && awaitingPushGate ? `
              <button type="button" onclick="triggerDeliverMission('${m.id}')" class="px-2.5 py-1 rounded-lg bg-emerald-700 hover:bg-emerald-600 text-[11px] font-mono font-semibold text-white">Push &amp; Tạo MR &rarr;</button>
              <button type="button" onclick="confirmLocalOnlyMission('${m.id}')" class="px-2.5 py-1 rounded-lg bg-paper-2 dark:bg-slate-800 text-[11px] font-mono text-ink dark:text-slate-200">Local</button>
            ` : ''}
            ${selTask ? `<button type="button" onclick="showTaskDetailModal('${selTask.id}')" class="px-2.5 py-1 rounded-lg bg-paper-2 dark:bg-slate-800 hover:bg-line text-[11px] font-mono text-ink dark:text-slate-200">Chi tiết &rarr;</button>` : ''}
          </div>
        </div>
        <div class="flex items-center gap-2 border-b border-line/70 dark:border-slate-800">
          ${tabBtn('activity', 'fa-list-ul', 'Activity')}
          ${tabBtn('artifacts', 'fa-folder-open', `Artifacts${artifactUrls.length ? ` (${artifactUrls.length})` : ''}`)}
          ${tabBtn('verification', 'fa-circle-check', 'Verification')}
          ${tabBtn('context', 'fa-file-lines', 'Context')}
        </div>
        ${tabBodyHtml}
      </div>

      <div class="lg:col-span-4 space-y-3">
        <div class="pamc-pipeline-box p-4 rounded-2xl bg-surface/95 dark:bg-slate-900 border border-line dark:border-slate-700 space-y-2.5 text-xs shadow-sm">
          <div class="flex items-center justify-between">
            <span class="font-bold text-ink dark:text-white flex items-center gap-1.5"><i class="fa-solid fa-shield-halved text-indigo-600 dark:text-indigo-400"></i> Verification</span>
            <span class="text-[11px] font-mono text-muted">${verPassedCount} / 3</span>
          </div>
          <div class="space-y-2 text-[11px]">
            ${renderVerRow('Lint &amp; Analyze', lintStatus)}
            ${renderVerRow('Secret &amp; Scope', secStatus)}
            ${renderVerRow('Test &amp; Review', testStatus)}
            ${testStatus === 'RUN' ? '<div class="mt-1.5 h-1.5 w-full rounded-full bg-amber-100 overflow-hidden"><div class="pamc-shimmer-bar h-full w-1/2 rounded-full bg-amber-500"></div></div>' : ''}
          </div>
        </div>

        <div class="pamc-pipeline-box p-4 rounded-2xl bg-surface/95 dark:bg-slate-900 border border-line dark:border-slate-700 space-y-2.5 text-xs shadow-sm">
          <div class="font-bold text-ink dark:text-white flex items-center gap-1.5"><i class="fa-solid fa-robot text-blue-600 dark:text-blue-400"></i> Agent &amp; Skills</div>
          <div class="flex items-center justify-between gap-2">
            <span class="font-semibold text-ink dark:text-white truncate">${escapeHtml(selectedNode.agentLabel)}</span>
            <span class="px-2 py-0.5 rounded-md text-[10px] font-mono ${selectedNode.theme.iconBox} shrink-0">${escapeHtml(selTask?.requiredRole || selectedNode.label)}</span>
          </div>
          ${loadedSkills.length > 0 ? `
            <div class="flex flex-wrap gap-1.5 pt-0.5">
              ${loadedSkills.map(sk => `<span class="px-2 py-0.5 rounded-md text-[10px] font-mono bg-paper-2 dark:bg-slate-800 text-muted">${escapeHtml(sk)}</span>`).join('')}
            </div>
          ` : `<div class="text-[10.5px] font-mono text-muted">Specialization: ${escapeHtml(selTask?.requiredSpecialization || 'general')}</div>`}
          ${selectedNode.proj?.reason ? `
            <div class="text-[10.5px] font-mono text-muted pt-1 border-t border-line/60 dark:border-slate-800">
              Routing: ${escapeHtml(selectedNode.proj.reason)}
            </div>
          ` : ''}
        </div>
      </div>
    </div>
  `;
};

window.renderSmartPlanCard = function ({ m, missionTasks, state, escapeHtml, displayAgentName, getStatusBadge, latestReviewLog }) {
  const projMap = (window.__pamcProjectedByMission && window.__pamcProjectedByMission[m.id]) || {};
  const descFiles = ((m.description || '').match(/\b(?:lib|src|test|integration_test|docs|scripts|android|ios)\/[A-Za-z0-9_.\-/]+\.[A-Za-z0-9]+\b/g) || []);
  const scopeFiles = Array.from(new Set([
    ...descFiles,
    ...missionTasks.flatMap(t => t.filesAffected || [])
  ])).slice(0, 14);
  const isPreRun = m.status === 'DRAFT' || m.status === 'PLANNED';
  return `
    <details ${isPreRun ? 'open' : ''} class="rounded-2xl bg-surface dark:bg-slate-900/90 border border-line dark:border-slate-800 shadow-soft p-3.5 space-y-2.5 text-xs">
      <summary class="cursor-pointer font-bold uppercase tracking-[0.12em] text-muted dark:text-slate-300 flex items-center justify-between select-none">
        <span class="flex items-center gap-2"><i class="fa-solid fa-clipboard-list text-sage-deep dark:text-brand-400"></i> Smart Plan &amp; Phân công (${missionTasks.length} bước)</span>
        <span class="text-[10px] font-mono font-normal text-muted/80">${scopeFiles.length} file trong scope</span>
      </summary>
      ${missionTasks.length > 0 ? `
        <div class="divide-y divide-line/60 dark:divide-slate-800 border border-line/70 dark:border-slate-800 rounded-xl overflow-hidden">
          ${missionTasks.map((mt, i) => {
            const ag = mt.assignedAgentId ? (state.agents || []).find(a => a.id === mt.assignedAgentId) : null;
            const proj = !mt.assignedAgentId ? projMap[mt.id] : null;
            const who = ag ? `${displayAgentName(ag.name)} (${ag.provider})` : (proj ? `Dự kiến: ${proj.provider}` : 'PAGBR auto');
            return `
              <div class="px-3 py-2 bg-surface dark:bg-slate-900/60 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <div class="min-w-0 flex-1">
                  <span class="font-mono text-muted mr-1.5">#${i + 1}</span>
                  <span class="font-semibold text-ink dark:text-slate-100">${escapeHtml(mt.title)}</span>
                </div>
                <div class="flex items-center gap-2 shrink-0 font-mono text-[10px]">
                  <span class="px-1.5 py-0.5 rounded bg-paper-2 dark:bg-slate-800 text-muted">${escapeHtml(mt.requiredRole || 'DEV')}</span>
                  <span class="text-sage-deep dark:text-brand-400">${escapeHtml(who)}</span>
                  <span class="px-1.5 py-0.5 rounded ${getStatusBadge(mt.status)}">${mt.status}</span>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      ` : '<div class="text-muted text-[11px] italic">Chưa phân rã task — bấm "Decompose &amp; Plan" để Smart Plan tạo DAG.</div>'}
      ${scopeFiles.length > 0 ? `
        <div class="space-y-1">
          <div class="text-[10px] font-mono uppercase tracking-wider text-muted">File scope được phép sửa</div>
          <div class="flex flex-wrap gap-1.5">
            ${scopeFiles.map(f => `<code class="px-2 py-0.5 rounded-md bg-paper-2 dark:bg-slate-800 text-[10px] font-mono text-ink/85 dark:text-slate-300">${escapeHtml(f)}</code>`).join('')}
          </div>
        </div>
      ` : ''}
      ${latestReviewLog ? `
        <div class="px-2.5 py-1.5 rounded-lg bg-paper-2/70 dark:bg-slate-800/70 text-[11px] text-ink/80 dark:text-slate-300 font-mono">
          Quality Gate gần nhất: ${escapeHtml(latestReviewLog.message)}
        </div>
      ` : ''}
      <div class="flex flex-wrap items-center justify-end gap-2 pt-1">
        <button onclick="openEditMissionPlanModal('${m.id}')" class="px-2.5 py-1 rounded-lg bg-paper-2 dark:bg-slate-800 hover:bg-line text-[11px] font-mono text-ink dark:text-slate-200">
          <i class="fa-solid fa-pen-to-square mr-1"></i> Sửa Plan / Scope
        </button>
        ${(m.status === 'DRAFT' || m.status === 'PLANNED') ? `
          <button onclick="triggerRerunMission('${m.id}')" class="px-3 py-1 rounded-lg bg-emerald-700 hover:bg-emerald-600 text-[11px] font-mono font-semibold text-white">
            <i class="fa-solid fa-play mr-1"></i> Duyệt &amp; Chạy Mission
          </button>
        ` : ''}
      </div>
    </details>
  `;
};
