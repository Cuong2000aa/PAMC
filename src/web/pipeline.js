// PAMC Execution Pipeline & Smart Plan Module
window.renderExecutionPipelinePanel = function ({ m, missionTasks, state, escapeHtml, displayAgentName }) {
                window.__pamcSelectedStageByMission = window.__pamcSelectedStageByMission || {};

                const mStatusUpper = String(m.status || 'DRAFT').toUpperCase();
                const isMissionCompleted = mStatusUpper === 'COMPLETED' || mStatusUpper === 'DELIVERED';
                const hasDeliveryEvidence = Boolean(m.deliveryUrl || m.prNumber || mStatusUpper === 'DELIVERED');
                const isFullyCompleted = isMissionCompleted && hasDeliveryEvidence;
                const awaitingPushGate = isMissionCompleted && !hasDeliveryEvidence;

                const defaultStages = [
                  { key: 'PLAN', label: 'Plan', icon: 'fa-file-lines', match: t => /phase 1\b|architecture|plan/i.test(t.title || '') },
                  { key: 'CODE', label: 'Code', icon: 'fa-code', match: t => /phase 2[a-z0-9]*|implementation/i.test(t.title || '') },
                  { key: 'QA', label: 'QA', icon: 'fa-shield-halved', match: t => /phase 3|\bqa\b|verification|\btest/i.test(t.title || '') },
                  { key: 'REVIEW', label: 'Review', icon: 'fa-magnifying-glass', match: t => /code review|\breview\b/i.test(t.title || '') },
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
                  if (!matched && isMissionCompleted) {
                    rawStatus = 'DONE';
                  }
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

                const STAGE_ACCENT = {
                  PLAN: { text: 'text-emerald-700 dark:text-emerald-300', bg: 'bg-emerald-500/15' },
                  CODE: { text: 'text-blue-700 dark:text-blue-300', bg: 'bg-blue-500/15' },
                  QA: { text: 'text-indigo-700 dark:text-indigo-300', bg: 'bg-indigo-500/15' },
                  REVIEW: { text: 'text-violet-700 dark:text-violet-300', bg: 'bg-violet-500/15' },
                  DELIVER: { text: 'text-teal-700 dark:text-teal-300', bg: 'bg-teal-500/15' },
                  COMPLETE: { text: 'text-emerald-700 dark:text-emerald-300', bg: 'bg-emerald-500/15' },
                  DB: { text: 'text-cyan-700 dark:text-cyan-300', bg: 'bg-cyan-500/15' }
                };

                const STATE_META = {
                  NOT_STARTED: { text: 'PENDING', icon: '○', badge: 'bg-stone-500/15 text-stone-600 dark:text-slate-400', border: 'border-stone-300/80 dark:border-slate-700/80 border-dashed', cardBg: 'bg-white/60 dark:bg-slate-900/50', badgeBg: '#78716C' },
                  RUNNING: { text: 'RUNNING', icon: '●', badge: 'bg-amber-500/20 text-amber-800 dark:text-amber-300', border: 'border-amber-500/80 pamc-stage-running', cardBg: 'bg-amber-50/90 dark:bg-amber-950/25', badgeBg: '#D97706' },
                  COMPLETED: { text: 'COMPLETED', icon: '✓', badge: 'bg-emerald-600 text-white', border: 'border-emerald-600/45 dark:border-emerald-500/40', cardBg: 'bg-white dark:bg-slate-900', badgeBg: '#15803D' },
                  WAITING_APPROVAL: { text: 'WAITING', icon: '⏳', badge: 'bg-purple-600 text-white', border: 'border-purple-500/60', cardBg: 'bg-purple-50/80 dark:bg-purple-950/20', badgeBg: '#7E22CE' },
                  FAILED: { text: 'FAILED', icon: '!', badge: 'bg-rose-600 text-white', border: 'border-rose-500/70', cardBg: 'bg-rose-50/80 dark:bg-rose-950/20', badgeBg: '#DC2626' },
                  BLOCKED: { text: 'BLOCKED', icon: '⊘', badge: 'bg-stone-700 text-white', border: 'border-stone-500/60', cardBg: 'bg-stone-100 dark:bg-slate-900', badgeBg: '#57534E' }
                };

                const projMap = (window.__pamcProjectedByMission && window.__pamcProjectedByMission[m.id]) || {};
                const nodes = stageItems.map((st, idx) => {
                  const t = st.t;
                  const execState = normalizeExecState(st.rawStatus);
                  const proj = t && !t.assignedAgentId ? projMap[t.id] : null;
                  const agent = t && t.assignedAgentId ? state.agents.find(a => a.id === t.assignedAgentId) : null;
                  const agentLabel = agent
                    ? `${displayAgentName(agent.name)} (${agent.provider})`
                    : (t?.assignedAgentId
                      ? t.assignedAgentId
                      : (proj ? `Dự kiến (PAGBR): ${proj.provider}${proj.reason ? ` · ${proj.reason}` : ''}` : (isMissionCompleted ? 'completed' : 'unassigned')));
                  const shortAgent = agent ? agent.provider : (proj ? `~${proj.provider}` : (isMissionCompleted ? 'completed' : 'auto'));
                  const stateMeta = STATE_META[execState] || STATE_META.NOT_STARTED;
                  const accent = execState === 'COMPLETED'
                    ? (STAGE_ACCENT[st.key] || STAGE_ACCENT.PLAN)
                    : { text: execState === 'RUNNING' ? 'text-amber-700 dark:text-amber-300' : execState === 'FAILED' ? 'text-rose-700 dark:text-rose-300' : execState === 'WAITING_APPROVAL' ? 'text-purple-700 dark:text-purple-300' : 'text-stone-500 dark:text-slate-400', bg: execState === 'RUNNING' ? 'bg-amber-500/15' : execState === 'FAILED' ? 'bg-rose-500/15' : execState === 'WAITING_APPROVAL' ? 'bg-purple-500/15' : 'bg-stone-500/10' };

                  return { ...st, idx, execState, agent, proj, agentLabel, shortAgent, stateMeta, accent };
                });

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

                const trackHtml = nodes.map((n, idx) => {
                  const isSelected = n.key === selectedKey;
                  const isRunningStage = n.execState === 'RUNNING';
                  const isCompletedStage = n.execState === 'COMPLETED';
                  const isWaitingStage = n.execState === 'WAITING_APPROVAL';
                  const next = nodes[idx + 1];
                  const isRunningEdge = next && (n.execState === 'RUNNING' || (n.execState === 'COMPLETED' && next.execState === 'RUNNING'));
                  const isCompletedEdge = next && n.execState === 'COMPLETED' && !isRunningEdge;
                  const topBarColor = isCompletedStage ? 'bg-emerald-500' : isRunningStage ? 'bg-amber-500' : isWaitingStage ? 'bg-purple-500' : n.execState === 'FAILED' ? 'bg-rose-500' : 'bg-stone-300/60 dark:bg-slate-700';

                  const connectorHtml = next ? `
                    <div class="flex items-center w-4 sm:w-5 shrink-0" aria-hidden="true">
                      <div class="h-[3px] flex-1 rounded-full relative overflow-hidden ${isRunningEdge ? 'bg-amber-400/35' : isCompletedEdge ? 'bg-emerald-600/80' : 'bg-stone-300/80 dark:bg-slate-700'}">
                        ${isRunningEdge ? '<div class="pamc-beam-flow absolute inset-y-0 left-0 w-1/2 rounded-full bg-amber-500"></div>' : ''}
                        ${isCompletedEdge ? '<div class="pamc-flow-dot absolute top-0 left-0 w-2 h-full rounded-full bg-emerald-200/90"></div>' : ''}
                      </div>
                      <i class="fa-solid fa-chevron-right text-[9px] -ml-0.5 ${isRunningEdge ? 'text-amber-600' : isCompletedEdge ? 'text-emerald-600' : 'text-stone-400 dark:text-slate-600'}"></i>
                    </div>
                  ` : '';

                  const ROLE_TAGS = {
                    PLAN: 'BA · TL · PM',
                    DB: 'DBA · Schema',
                    CODE: (n.matchedList && n.matchedList.length > 1) ? `${n.matchedList.length} nhánh song song` : 'Dev · Scope',
                    QA: 'QC · Test',
                    REVIEW: 'TechLead · Diff',
                    DELIVER: 'Scoped Git',
                    COMPLETE: 'Verified'
                  };
                  const roleTag = ROLE_TAGS[n.key] || '';
                  const durMs = n.t && n.t.startedAt && n.t.completedAt ? Math.max(1000, n.t.completedAt - n.t.startedAt) : 0;
                  const durStr = durMs > 0 ? (durMs >= 60000 ? `${Math.round(durMs / 60000)}m` : `${Math.round(durMs / 1000)}s`) : '';

                  return `
                    <button type="button"
                      onclick="selectPipelineStage('${m.id}', '${n.key}')"
                      class="pamc-stage-card relative overflow-hidden flex-1 min-w-0 text-left p-2.5 pt-3 rounded-xl border ${n.stateMeta.cardBg} ${n.stateMeta.border} ${isSelected ? 'ring-2 ring-ink/85 dark:ring-brand-400 shadow-md -translate-y-0.5' : 'hover:border-ink/40'} cursor-pointer">
                      <span class="absolute top-0 inset-x-0 h-[3px] ${topBarColor}"></span>
                      <div class="flex items-center justify-between gap-1 mb-1.5">
                        <span class="relative w-6 h-6 rounded-lg ${n.accent.bg} ${n.accent.text} flex items-center justify-center text-[11px] shrink-0">
                          ${isRunningStage ? '<span class="pamc-radar-ping absolute inset-0 rounded-lg bg-amber-400"></span>' : ''}
                          <i class="fa-solid ${n.icon} relative z-10"></i>
                        </span>
                        <span class="px-1.5 py-0.5 rounded-full text-[8px] font-mono font-bold whitespace-nowrap ${n.stateMeta.badge}">${n.stateMeta.icon} ${n.stateMeta.text}</span>
                      </div>
                      <div class="text-[12px] font-bold text-ink dark:text-white truncate">${escapeHtml(n.label)}</div>
                      <div class="text-[9px] font-mono text-muted/85 dark:text-slate-400 truncate">${escapeHtml(roleTag)}</div>
                      <div class="flex items-center justify-between gap-1 text-[9.5px] font-mono text-muted dark:text-slate-400 mt-1 pt-1 border-t border-line/40 dark:border-slate-800/70">
                        <span class="truncate">${escapeHtml(n.shortAgent)}</span>
                        ${durStr ? `<span class="shrink-0 opacity-75">${durStr}</span>` : ''}
                      </div>
                    </button>
                    ${connectorHtml}
                  `;
                }).join('');

                const selTask = selectedNode.t;
                const selLogs = selTask && Array.isArray(selTask.executionLogs) ? selTask.executionLogs.slice(-5).reverse() : [];
                const showErrorBanner = selectedNode.execState === 'FAILED' || selectedNode.execState === 'BLOCKED';
                const selErrors = showErrorBanner && selTask && Array.isArray(selTask.executionLogs)
                  ? selTask.executionLogs.filter(l => l.level === 'ERROR' || /fail|error|violation/i.test(l.message || '')).slice(-3)
                  : [];
                const fmtTs = (ts) => ts ? new Date(ts).toLocaleString('vi-VN') : '—';

                const inspectorHtml = `
                  <div class="p-3 rounded-xl bg-surface/95 dark:bg-slate-900 border border-line dark:border-slate-700 space-y-2 text-xs">
                    <div class="flex flex-wrap items-center justify-between gap-2">
                      <div class="flex items-center gap-2">
                        <span class="px-2 py-0.5 rounded text-[10px] font-mono font-bold text-white" style="background:${selectedNode.stateMeta.badgeBg}">${selectedNode.stateMeta.icon} ${selectedNode.stateMeta.text}</span>
                        <span class="font-bold text-sm text-ink dark:text-white">${escapeHtml(selectedNode.label)}</span>
                        <span class="text-[11px] font-mono text-muted">&middot; ${escapeHtml(selectedNode.agentLabel)}</span>
                      </div>
                      <div class="flex items-center gap-2">
                        ${selectedNode.key === 'DELIVER' && awaitingPushGate ? `
                          <button type="button" onclick="triggerDeliverMission('${m.id}')" class="px-2.5 py-1 rounded-lg bg-emerald-700 hover:bg-emerald-600 text-[11px] font-mono font-semibold text-white">
                            Push &amp; Tạo MR &rarr;
                          </button>
                          <button type="button" onclick="confirmLocalOnlyMission('${m.id}')" class="px-2.5 py-1 rounded-lg bg-paper-2 dark:bg-slate-800 hover:bg-line text-[11px] font-mono text-ink dark:text-slate-200">
                            Hoàn tất Local (chưa push)
                          </button>
                        ` : ''}
                        ${selTask ? `
                          <button type="button" onclick="showTaskDetailModal('${selTask.id}')" class="px-2.5 py-1 rounded-lg bg-paper-2 dark:bg-slate-800 hover:bg-line text-[11px] font-mono text-ink dark:text-slate-200">
                            Chi tiết Task &rarr;
                          </button>
                        ` : ''}
                      </div>
                    </div>
                    ${selTask ? `
                      <div class="grid grid-cols-1 md:grid-cols-3 gap-2 text-[11px] font-mono bg-paper-muted/60 dark:bg-slate-950/60 p-2 rounded-lg">
                        <div class="truncate" title="${escapeHtml(selTask.title)}"><span class="text-muted">Task:</span> <span class="text-ink dark:text-white">${escapeHtml(selTask.title)}</span></div>
                        <div><span class="text-muted">Start:</span> <span class="text-ink dark:text-white">${fmtTs(selTask.startedAt)}</span></div>
                        <div><span class="text-muted">End:</span> <span class="text-ink dark:text-white">${fmtTs(selTask.completedAt)}</span></div>
                      </div>
                      ${(selTask.resolutionSummary || (selectedNode.key === 'PLAN' && selTask.description)) ? `
                        <div class="text-[11px] text-ink/85 dark:text-slate-200 bg-paper-2/40 dark:bg-slate-800/40 p-2.5 rounded-lg whitespace-pre-wrap leading-relaxed max-h-56 overflow-y-auto">
                          <span class="font-mono text-[10px] uppercase text-muted block mb-1">${selectedNode.key === 'PLAN' ? 'Chi tiết Plan' : 'Output'}</span>
                          ${escapeHtml(String(selectedNode.key === 'PLAN' ? (selTask.resolutionSummary && selTask.resolutionSummary !== 'Task executed, quality verified, and code review approved.' ? selTask.resolutionSummary : selTask.description) : selTask.resolutionSummary).slice(0, selectedNode.key === 'PLAN' ? 1400 : 280))}
                        </div>
                      ` : ''}
                      ${(selTask.filesAffected && selTask.filesAffected.length) ? `
                        <div class="text-[10px] font-mono text-muted">Artifacts: ${selTask.filesAffected.map(f => `<code class="px-1 py-0.5 rounded bg-paper-2 dark:bg-slate-800 text-ink dark:text-slate-300">${escapeHtml(f)}</code>`).join(' ')}</div>
                      ` : ''}
                      ${selErrors.length > 0 ? `
                        <div class="p-2 rounded-lg bg-rose-50 dark:bg-rose-950/30 border border-rose-300 dark:border-rose-700/50 text-[11px] text-rose-800 dark:text-rose-200 font-mono space-y-0.5">
                          ${selErrors.map(e => `<div>! ${escapeHtml(e.message)}</div>`).join('')}
                        </div>
                      ` : ''}
                      ${selLogs.length > 0 ? `
                        <div class="text-[10px] font-mono text-muted space-y-0.5 max-h-20 overflow-y-auto border-t border-dashed border-line pt-1.5">
                          ${selLogs.map(l => `<div>[${new Date(l.timestamp).toLocaleTimeString('vi-VN')}] ${escapeHtml(l.level)}: ${escapeHtml(String(l.message).slice(0, 140))}</div>`).join('')}
                        </div>
                      ` : ''}
                    ` : `
                      <div class="text-[11px] text-muted font-mono">Chưa có task thực thi cho bước này (${escapeHtml(selectedNode.stateMeta.text)}).</div>
                    `}
                  </div>
                `;

                const progressPct = Math.round((completedStagesCount / Math.max(1, nodes.length)) * 100);
                return `
                  <div class="space-y-2">
                    <div class="flex items-center justify-between gap-2">
                      <div class="flex items-center gap-2">
                        <span class="text-[11px] font-bold uppercase tracking-[0.12em] text-muted">Execution Pipeline</span>
                        <span class="text-[10px] font-mono px-1.5 py-0.5 rounded bg-paper-2 dark:bg-slate-800 text-muted">${completedStagesCount}/${nodes.length}</span>
                      </div>
                      <span class="px-2.5 py-0.5 rounded-full border text-[10px] font-mono font-semibold ${overallBadge.cls}">${overallBadge.text}</span>
                    </div>
                    <div class="h-1 w-full rounded-full bg-stone-200/80 dark:bg-slate-800 overflow-hidden">
                      <div class="h-full rounded-full transition-all duration-500 ${isFullyCompleted ? 'bg-emerald-600' : nodes.some(n => n.execState === 'RUNNING') ? 'bg-amber-500' : 'bg-sage'}" style="width:${progressPct}%"></div>
                    </div>
                  </div>
                  <div class="w-full overflow-x-auto pb-1">
                    <div class="flex items-center w-full min-w-[600px]">
                      ${trackHtml}
                    </div>
                  </div>
                  ${inspectorHtml}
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
                <details ${isPreRun ? 'open' : ''} class="rounded-2xl bg-surface dark:bg-slate-900 border border-line dark:border-slate-800 shadow-soft p-3.5 text-xs">
                  <summary class="cursor-pointer font-bold uppercase tracking-[0.12em] text-muted dark:text-slate-300 flex items-center justify-between select-none">
                    <span class="flex items-center gap-2"><i class="fa-solid fa-clipboard-list text-sage-deep dark:text-brand-400"></i> Smart Plan &amp; Phân công (${missionTasks.length} bước)</span>
                    <span class="text-[10px] font-mono font-normal text-muted">${escapeHtml(m.gitBranch || 'main')}</span>
                  </summary>
                  <div class="mt-3 pt-3 border-t border-line dark:border-slate-800 space-y-3">
                    <div class="text-xs text-ink/85 dark:text-slate-200 whitespace-pre-wrap leading-relaxed bg-paper-muted/70 dark:bg-slate-950/60 p-3 rounded-xl border border-line/60 dark:border-slate-800">${escapeHtml(m.description || 'Chưa có mô tả chi tiết.')}</div>

                    ${missionTasks.length > 0 ? `
                      <div class="space-y-1.5">
                        <div class="text-[10px] font-bold uppercase tracking-[0.1em] text-muted">Phân rã bước &amp; Phân công PAGBR</div>
                        <div class="divide-y divide-line dark:divide-slate-800 rounded-xl border border-line dark:border-slate-800 overflow-hidden">
                          ${missionTasks.map((t, idx) => {
                            const assigned = t.assignedAgentId ? state.agents.find(a => a.id === t.assignedAgentId) : null;
                            const proj = !t.assignedAgentId ? projMap[t.id] : null;
                            const who = assigned
                              ? `${displayAgentName(assigned.name)} (${assigned.provider})`
                              : (proj ? `Dự kiến: ${proj.provider} (${proj.reason || 'PAGBR'})` : 'Tự chọn khi chạy');
                            return `
                              <div class="px-3 py-2 bg-surface dark:bg-slate-900/60 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                                <div class="min-w-0 flex-1">
                                  <span class="font-mono text-muted mr-1.5">#${idx + 1}</span>
                                  <span class="font-semibold text-ink dark:text-white">${escapeHtml(t.title)}</span>
                                </div>
                                <div class="flex items-center gap-2 shrink-0 font-mono text-[10px]">
                                  <span class="px-2 py-0.5 rounded bg-paper-2 dark:bg-slate-800 text-ink/80 dark:text-slate-300">${escapeHtml(who)}</span>
                                  <span class="px-1.5 py-0.5 rounded ${getStatusBadge(t.status)}">${t.status}</span>
                                </div>
                              </div>
                            `;
                          }).join('')}
                        </div>
                      </div>
                    ` : ''}

                    <div class="space-y-1.5">
                      <div class="text-[10px] font-bold uppercase tracking-[0.1em] text-muted">Phạm vi file dự kiến (Scope Guard)</div>
                      <div class="flex flex-wrap gap-1.5">
                        ${scopeFiles.length > 0
                          ? scopeFiles.map(f => `<code class="px-1.5 py-0.5 rounded bg-paper-2 dark:bg-slate-800 text-[10px] font-mono text-ink/85 dark:text-slate-300">${escapeHtml(f)}</code>`).join('')
                          : '<span class="text-[11px] font-mono text-muted">Workspace</span>'}
                      </div>
                    </div>

                    ${latestReviewLog ? `
                      <div class="text-[11px] font-mono text-muted bg-paper-muted/60 dark:bg-slate-950/60 p-2.5 rounded-lg">
                        <span class="font-bold text-ink dark:text-slate-200">Auto-review:</span> ${escapeHtml(latestReviewLog.message)}
                      </div>
                    ` : ''}

                    ${isPreRun ? `
                      <div class="flex flex-wrap items-center justify-end gap-2 pt-1">
                        ${m.status === 'DRAFT' ? `
                          <button type="button" onclick="triggerPlanMission('${m.id}')" class="px-3.5 py-1.5 rounded-xl bg-sage hover:bg-sage-deep text-xs text-white font-semibold">Decompose &amp; Plan</button>
                        ` : `
                          <button type="button" onclick="triggerRerunMission('${m.id}')" class="px-3.5 py-1.5 rounded-xl bg-emerald-700 hover:bg-emerald-600 text-xs text-white font-semibold">Duyệt &amp; Chạy Mission &rarr;</button>
                        `}
                      </div>
                    ` : ''}
                  </div>
                </details>
              `;
};
