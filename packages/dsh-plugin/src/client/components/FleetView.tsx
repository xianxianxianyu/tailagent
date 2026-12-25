import { useState } from 'react';
import {
  Button,
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconFolderOpenOutlineRegular,
  IconRefreshOutlineRegular,
  IconStopFillRegular,
  IconTrashOutlineRegular,
  Input,
  StateDot,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives/client';
import type {
  FleetNodeSummary,
  FleetSnapshot,
  MergeStackEntry,
  TailAgentStateSnapshot,
  TaskRecord,
} from '../../shared/api.ts';
import type { TailAgentLocaleKey } from '../locales.ts';
import { formatTemplate } from '../utils.ts';
import { GcAuditCard } from './GcAuditCard.tsx';

interface FleetViewProps {
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly fleet: FleetSnapshot | null;
  readonly t: (key: TailAgentLocaleKey, vars?: Readonly<Record<string, string | number>>) => string;
  readonly onRefresh: () => void;
  readonly onRegisterRepo: (path: string) => Promise<void>;
  readonly onRefreshProject: (projectId: string) => Promise<void>;
  readonly onJumpToTask: (roomId: string, taskId: string) => void;
  readonly onStopTask: (taskId: string) => Promise<TaskRecord>;
  readonly onTriggerBlindReview: (parentTaskId: string, targetPeerId?: string) => Promise<void>;
  readonly onRunGcAudit: (projectId?: string) => Promise<void>;
  readonly onConfirmGcCleanup: (auditId: string, workspacePaths: readonly string[]) => Promise<void>;
  readonly onDismissGcAudit: (auditId: string) => Promise<void>;
  readonly onInspectMergeStack: () => Promise<void>;
  readonly onExecuteTaskMerge: (taskId: string) => Promise<void>;
  readonly onExecuteMergeStack: () => Promise<void>;
}

function buildFallbackFleet(snapshot: TailAgentStateSnapshot | null): FleetSnapshot | null {
  if (!snapshot) return null;
  const allTasks: TaskRecord[] = Object.values(snapshot.tasksByRoom ?? {}).flat();
  const countFor = (peerId: string) => {
    const mine = allTasks.filter((task) => task.ownerPeerId === peerId);
    let drafting = 0;
    let queued = 0;
    let running = 0;
    let done = 0;
    let cancelled = 0;
    for (const task of mine) {
      if (task.status === 'drafting' || task.status === 'ready') drafting += 1;
      else if (task.status === 'queued') queued += 1;
      else if (
        task.status === 'dispatching' ||
        task.status === 'running' ||
        task.status === 'awaiting_approval' ||
        task.status === 'verifying'
      ) {
        running += 1;
      } else if (task.status === 'completed' || task.status === 'merged' || task.status === 'ready_to_merge') {
        done += 1;
      } else {
        cancelled += 1;
      }
    }
    return { drafting, queued, running, done, cancelled, total: mine.length };
  };

  const selfNode: FleetNodeSummary = {
    peerId: snapshot.self.peerId,
    displayName: snapshot.self.displayName,
    agentHandle: snapshot.self.agentHandle,
    isSelf: true,
    online: true,
    ...(snapshot.self.pluginVersion ? { pluginVersion: snapshot.self.pluginVersion } : {}),
    ...(snapshot.self.tailscale ? { tailscale: snapshot.self.tailscale } : {}),
    projects: snapshot.projects ?? [],
    workspaces: snapshot.workspaces ?? [],
    handSessions: snapshot.handSessions ?? [],
    brainQueueDepth: allTasks.filter((task) => task.status === 'queued' || task.status === 'dispatching').length,
    pendingGcCount: 0,
    pendingMergeCount: allTasks.filter((task) => task.status === 'ready_to_merge').length,
    roomCount: snapshot.rooms.length,
    taskCounts: countFor(snapshot.self.peerId),
    settings: snapshot.nodeSettings,
    playbooksAvailable: snapshot.playbooksSummary?.available ?? false,
    playbooksCount: snapshot.playbooksSummary?.count ?? 0,
  };

  const remoteNodes: FleetNodeSummary[] = snapshot.peers.map((peer) => ({
    peerId: peer.peerId,
    displayName: peer.displayName,
    agentHandle: peer.agentHandle,
    isSelf: false,
    online: peer.connected,
    trustSource: peer.trustSource,
    sameAccount: peer.sameAccount,
    projects: [],
    workspaces: [],
    roomCount: snapshot.rooms.filter((r) => r.members.some((m) => m.peerId === peer.peerId)).length,
    taskCounts: countFor(peer.peerId),
  }));

  return {
    generatedAt: Date.now(),
    selfPeerId: snapshot.self.peerId,
    nodes: [selfNode, ...remoteNodes],
    gcAudits: snapshot.gcAudits ?? [],
    mergeQueue: [],
  };
}

function mergeTone(readiness: MergeStackEntry['readiness']): 'success' | 'info' | 'warning' | 'danger' | 'neutral' {
  switch (readiness) {
    case 'ready':
    case 'merged':
      return 'success';
    case 'needs_reverify':
    case 'dirty':
    case 'locked':
    case 'blocked_by_dependency':
      return 'warning';
    case 'changes_requested':
    case 'blocked':
    case 'conflict_circuit_broken':
      return 'danger';
    case 'awaiting_review':
      return 'info';
    case 'not_worktree':
      return 'neutral';
  }
}

export function FleetView({
  snapshot,
  fleet,
  t,
  onRefresh,
  onRegisterRepo,
  onRefreshProject,
  onJumpToTask,
  onStopTask,
  onTriggerBlindReview,
  onRunGcAudit,
  onConfirmGcCleanup,
  onDismissGcAudit,
  onInspectMergeStack,
  onExecuteTaskMerge,
  onExecuteMergeStack,
}: FleetViewProps) {
  const [repoPath, setRepoPath] = useState(snapshot?.nodeSettings?.defaultWorkspaceRoot ?? '');
  const [registering, setRegistering] = useState(false);
  const [regError, setRegError] = useState<string | null>(null);
  const [auditingAll, setAuditingAll] = useState(false);
  const [mergingStack, setMergingStack] = useState(false);
  const [mergeError, setMergeError] = useState<string | null>(null);
  const [collapsedProjects, setCollapsedProjects] = useState<ReadonlySet<string>>(() => new Set());
  const [reviewTargets, setReviewTargets] = useState<Readonly<Record<string, string>>>({});

  const effectiveFleet = fleet ?? buildFallbackFleet(snapshot);
  const allTasks = Object.values(snapshot?.tasksByRoom ?? {}).flat();
  const roomNameById = new Map((snapshot?.rooms ?? []).map((r) => [r.roomId, r.name]));
  const projectNameById = new Map((snapshot?.projects ?? []).map((p) => [p.projectId, p.name]));
  const gcAudits = effectiveFleet?.gcAudits ?? snapshot?.gcAudits ?? [];
  const mergeQueue = effectiveFleet?.mergeQueue ?? [];
  const remoteDispatchTargets = (effectiveFleet?.nodes ?? []).filter(
    (n) => !n.isSelf && n.online && n.sameAccount && n.supportsTaskDispatch,
  );

  // Deduplicate GC audits to show the latest audit per project first, keeping pending audits visible.
  const latestAuditsByProject = new Map<string, (typeof gcAudits)[number]>();
  for (const audit of gcAudits) {
    if (!latestAuditsByProject.has(audit.projectId)) {
      latestAuditsByProject.set(audit.projectId, audit);
    }
  }
  const visibleAudits = [...latestAuditsByProject.values()];

  const toggleProject = (projectKey: string) => {
    setCollapsedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(projectKey)) next.delete(projectKey);
      else next.add(projectKey);
      return next;
    });
  };

  const handleDiscover = async () => {
    const trimmed = repoPath.trim();
    if (!trimmed) return;
    setRegistering(true);
    setRegError(null);
    try {
      await onRegisterRepo(trimmed);
      setRepoPath('');
    } catch (err) {
      setRegError(err instanceof Error ? err.message : String(err));
    } finally {
      setRegistering(false);
    }
  };

  const handleAuditAll = async () => {
    setAuditingAll(true);
    try {
      await onRunGcAudit();
    } finally {
      setAuditingAll(false);
    }
  };

  const handleMergeStack = async () => {
    setMergingStack(true);
    setMergeError(null);
    try {
      await onExecuteMergeStack();
    } catch (err) {
      setMergeError(err instanceof Error ? err.message : String(err));
    } finally {
      setMergingStack(false);
    }
  };

  const handleMergeOne = async (taskId: string) => {
    setMergeError(null);
    try {
      await onExecuteTaskMerge(taskId);
    } catch (err) {
      setMergeError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <main className="ta-subpage" data-testid="ta-fleet-view">
      <div className="ta-subpage-inner ta-fleet-inner">
        <div className="ta-subpage-header">
          <div>
            <h1 className="ta-subpage-title">{t('fleet.title')}</h1>
            <p className="ta-subpage-subtitle">{t('fleet.subtitle')}</p>
          </div>
          <div className="ta-chip-row">
            <Button
              variant="outline"
              size="sm"
              data-testid="ta-fleet-audit-all-btn"
              icon={<IconTrashOutlineRegular size={13} />}
              disabled={auditingAll || (snapshot?.projects?.length ?? 0) === 0}
              onClick={() => void handleAuditAll()}
            >
              {t('fleet.auditAllBtn')}
            </Button>
            <Button variant="outline" size="sm" icon={<IconRefreshOutlineRegular size={13} />} onClick={onRefresh}>
              {t('common.refresh')}
            </Button>
          </div>
        </div>

        <section className="ta-card">
          <div className="ta-card-title">{t('fleet.registerRepoTitle')}</div>
          <div className="ta-inline-form">
            <Input
              data-testid="ta-fleet-repo-input"
              value={repoPath}
              placeholder={t('fleet.registerRepoPlaceholder')}
              onChange={(e) => setRepoPath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleDiscover();
              }}
            />
            <Button
              variant="primary"
              size="sm"
              data-testid="ta-fleet-repo-submit"
              disabled={registering || !repoPath.trim()}
              onClick={() => void handleDiscover()}
            >
              {t('fleet.registerRepoBtn')}
            </Button>
          </div>
          {regError && <div className="ta-form-error">{regError}</div>}
        </section>

        <div className="ta-fleet-grid">
          {(effectiveFleet?.nodes ?? []).map((node) => {
            const nodeTasks = allTasks.filter((task) => task.ownerPeerId === node.peerId);
            const activeWorktrees = node.isSelf
              ? node.workspaces.filter((ws) => ws.kind === 'worktree' && ws.status !== 'removed').length
              : (node.remoteWorkspaces ?? []).filter((ws) => ws.kind === 'worktree' && ws.status !== 'removed').length;
            const pendingOps = (node.pendingGcCount ?? 0) + (node.pendingMergeCount ?? 0);
            const lockedWsIds = new Set(
              nodeTasks.filter((task) => task.writeLockHeld && task.workspaceId).map((task) => task.workspaceId!),
            );

            return (
              <section key={node.peerId} className="ta-card ta-fleet-card" data-testid={`ta-fleet-node-${node.peerId}`}>
                <div className="ta-fleet-card-head">
                  <div className="ta-fleet-node-title">
                    <StateDot state={node.online ? 'done' : 'idle'} size={8} />
                    <strong>{node.displayName}</strong>
                    <span className="ta-mono-muted">@{node.agentHandle}</span>
                  </div>
                  <div className="ta-chip-row">
                    {node.isSelf ? (
                      <Tag tone="info">{t('common.local')}</Tag>
                    ) : (
                      <Tag tone={node.sameAccount ? 'info' : 'neutral'}>
                        {node.trustSource === 'lan-code'
                          ? t('sidebar.lan')
                          : node.sameAccount
                            ? t('sidebar.sameAccount')
                            : t('sidebar.shared')}
                      </Tag>
                    )}
                    {node.os && <Tag tone="neutral">{node.os}</Tag>}
                    {node.pluginVersion && <Tag tone="neutral">v{node.pluginVersion}</Tag>}
                  </div>
                </div>

                {node.settings && (
                  <div className="ta-chip-row">
                    <Tag tone="neutral">{t('fleet.modelMouth')}: {node.settings.mouthModel || 'auto'}</Tag>
                    <Tag tone="neutral">{t('fleet.modelBrain')}: {node.settings.brainModel}</Tag>
                    <Tag tone="neutral">{t('fleet.modelHand')}: {node.settings.handCli}:{node.settings.handModel}</Tag>
                    <Tag tone="warning">{node.settings.permissionPreset}</Tag>
                  </div>
                )}

                <div className="ta-stat-row">
                  <div className="ta-stat-box">
                    <span className="ta-stat-num">{node.taskCounts.running}</span>
                    <span className="ta-stat-label">{t('fleet.statRunning')}</span>
                  </div>
                  <div className="ta-stat-box">
                    <span className="ta-stat-num">{node.brainQueueDepth ?? node.taskCounts.queued}</span>
                    <span className="ta-stat-label">{t('fleet.statQueued')}</span>
                  </div>
                  <div className="ta-stat-box">
                    <span className="ta-stat-num">{activeWorktrees}</span>
                    <span className="ta-stat-label">{t('fleet.statWorktrees')}</span>
                  </div>
                  <div className="ta-stat-box">
                    <span className="ta-stat-num">{pendingOps}</span>
                    <span className="ta-stat-label">{t('fleet.statPendingOps')}</span>
                  </div>
                </div>

                {node.isSelf ? (
                  <>
                    <div className="ta-subhead-inline">{t('sidebar.workspaces')}</div>
                    {node.projects.length === 0 ? (
                      <div className="ta-empty-hint">{t('fleet.noProjects')}</div>
                    ) : (
                      <div className="ta-project-tree">
                        {node.projects.map((project) => {
                          const wsList = node.workspaces.filter((ws) => ws.projectId === project.projectId);
                          const collapsed = collapsedProjects.has(project.projectId);
                          return (
                            <div key={project.projectId} className="ta-project-block">
                              <div className="ta-project-head">
                                <button
                                  type="button"
                                  className="ta-project-name ta-project-toggle"
                                  onClick={() => toggleProject(project.projectId)}
                                >
                                  {collapsed ? <IconChevronRightOutlineRegular size={12} /> : <IconChevronDownOutlineRegular size={12} />}
                                  <IconFolderOpenOutlineRegular size={13} />
                                  <strong>{project.name}</strong>
                                  <span className="ta-mono-muted">{project.defaultBranch} ({wsList.length})</span>
                                </button>
                                <div className="ta-chip-row">
                                  <button
                                    type="button"
                                    className="ta-mini-btn"
                                    onClick={() => void onRunGcAudit(project.projectId)}
                                  >
                                    {t('fleet.auditNowBtn')}
                                  </button>
                                  <button
                                    type="button"
                                    className="ta-mini-btn"
                                    onClick={() => void onRefreshProject(project.projectId)}
                                  >
                                    {t('fleet.refreshProject')}
                                  </button>
                                </div>
                              </div>
                              {!collapsed && (
                                <div className="ta-project-ws-list">
                                  {wsList.map((ws) => {
                                    const wsSessions = (node.handSessions ?? []).filter((hs) => hs.workspaceId === ws.workspaceId);
                                    const activeHs = wsSessions.filter((hs) => hs.status === 'running' || hs.status === 'awaiting_approval');
                                    const isLocked = lockedWsIds.has(ws.workspaceId);
                                    return (
                                      <div key={ws.workspaceId} className="ta-project-ws-entry">
                                        <div className="ta-project-ws-row">
                                          <Tag tone={ws.kind === 'main' ? 'info' : 'warning'}>{ws.kind}</Tag>
                                          <span className="ta-mono-strong">{ws.branch ?? 'detached'}</span>
                                          {isLocked && <Tag tone="warning">{t('fleet.lockedBadge')}</Tag>}
                                          {ws.isDirty && (
                                            <Tag tone="warning">
                                              {formatTemplate(t('sidebar.wsDirty'), { count: ws.dirtyCount })}
                                            </Tag>
                                          )}
                                          {activeHs.length > 0 && (
                                            <Tag tone="info">{activeHs.length} active</Tag>
                                          )}
                                          <span className="ta-ws-path-ellipsis" title={ws.path}>{ws.path}</span>
                                        </div>
                                        {wsSessions.slice(0, 2).map((hs) => (
                                          <div key={hs.handSessionId} className="ta-ws-session-subrow">
                                            <StateDot state={hs.status === 'running' ? 'ongoing' : 'done'} size={5} />
                                            <span className="ta-mono-muted">
                                              {hs.handSessionId.slice(0, 10)} · {hs.runnerKind}/{hs.role} · {hs.status}
                                              {hs.externalConvId ? ` · conv:${hs.externalConvId.slice(0, 8)}` : ''}
                                            </span>
                                            {hs.status === 'running' && hs.taskId && (
                                              <button
                                                type="button"
                                                className="ta-mini-btn ta-danger"
                                                onClick={() => void onStopTask(hs.taskId!)}
                                              >
                                                <IconStopFillRegular size={9} /> {t('fleet.stopSession')}
                                              </button>
                                            )}
                                          </div>
                                        ))}
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {nodeTasks.length > 0 && (
                      <>
                        <div className="ta-subhead-inline">{t('fleet.recentTasks')}</div>
                        <div className="ta-fleet-task-list">
                          {nodeTasks.slice(0, 8).map((task) => {
                            const isRunning =
                              task.status === 'dispatching' ||
                              task.status === 'running' ||
                              task.status === 'awaiting_approval' ||
                              task.status === 'verifying';
                            return (
                              <div key={task.taskId} className="ta-fleet-task-row">
                                <div className="ta-fleet-task-info">
                                  <strong>{task.title}</strong>
                                  <span className="ta-mono-muted">
                                    #{roomNameById.get(task.roomId) ?? 'room'} · {task.playbookName} · rev {task.currentRev}
                                    {task.headSha ? ` · ${task.headSha.slice(0, 7)}` : ''}
                                  </span>
                                </div>
                                <div className="ta-chip-row">
                                  {task.reviewVerdict && (
                                    <Tag tone={task.reviewVerdict === 'approved' ? 'success' : 'danger'}>
                                      {task.reviewVerdict}
                                    </Tag>
                                  )}
                                  {task.needsReverify && (
                                    <Tag tone="warning">{t('fleet.needsReverify')}</Tag>
                                  )}
                                  <Tag tone={task.status === 'merged' ? 'success' : task.status === 'queued' ? 'info' : task.status === 'cancelled' ? 'danger' : 'neutral'}>
                                    {task.status}
                                  </Tag>
                                  {isRunning && (
                                    <button
                                      type="button"
                                      className="ta-mini-btn ta-danger"
                                      onClick={() => void onStopTask(task.taskId)}
                                    >
                                      {t('fleet.stopSession')}
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className="ta-mini-btn"
                                    onClick={() => onJumpToTask(task.roomId, task.taskId)}
                                  >
                                    {t('fleet.openTask')}
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </>
                    )}
                  </>
                ) : node.remoteProjects ? (
                  <>
                    <div className="ta-subhead-inline">{t('sidebar.workspaces')}</div>
                    <div className="ta-project-tree">
                      {node.remoteProjects.map((proj) => {
                        const projWs = (node.remoteWorkspaces ?? []).filter((w) => w.projectSlug === proj.slug);
                        return (
                          <div key={proj.slug} className="ta-project-block">
                            <div className="ta-project-head">
                              <span className="ta-project-name">
                                <IconFolderOpenOutlineRegular size={13} />
                                <strong>{proj.name}</strong>
                                <span className="ta-mono-muted">{proj.defaultBranch} · {proj.worktreeCount} wt</span>
                              </span>
                            </div>
                            {projWs.length > 0 && (
                              <div className="ta-project-ws-list">
                                {projWs.map((ws, idx) => (
                                  <div key={`${ws.projectSlug}-${ws.branch ?? idx}`} className="ta-project-ws-row">
                                    <Tag tone={ws.kind === 'main' ? 'info' : 'warning'}>{ws.kind}</Tag>
                                    <span className="ta-mono-strong">{ws.branch ?? 'detached'}</span>
                                    {ws.writeLocked && <Tag tone="warning">{t('fleet.lockedBadge')}</Tag>}
                                    {ws.isDirty && (
                                      <Tag tone="warning">
                                        {formatTemplate(t('sidebar.wsDirty'), { count: ws.dirtyCount })}
                                      </Tag>
                                    )}
                                    {ws.activeHandSessions > 0 && (
                                      <Tag tone="info">{ws.activeHandSessions} active</Tag>
                                    )}
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    {(node.remoteRunningTasks ?? []).length > 0 && (
                      <>
                        <div className="ta-subhead-inline">{t('fleet.recentTasks')}</div>
                        <div className="ta-fleet-task-list">
                          {(node.remoteRunningTasks ?? []).slice(0, 6).map((rt) => (
                            <div key={rt.taskId} className="ta-fleet-task-row">
                              <div className="ta-fleet-task-info">
                                <strong>{rt.title}</strong>
                                <span className="ta-mono-muted">{rt.playbookName} · rev {rt.currentRev}</span>
                              </div>
                              <Tag tone={rt.status === 'ready_to_merge' ? 'success' : 'info'}>{rt.status}</Tag>
                            </div>
                          ))}
                        </div>
                      </>
                    )}
                  </>
                ) : (
                  <div className="ta-empty-hint">
                    {formatTemplate(t('fleet.sharedRooms'), { count: node.roomCount })} ·{' '}
                    {node.online ? t('common.online') : t('common.offline')}
                    {node.sameAccount ? ` · ${t('fleet.telemetryPending')}` : ''}
                  </div>
                )}
              </section>
            );
          })}
        </div>

        {/* Pending Maintenance & Stacked Merge Queue */}
        <section className="ta-card" data-testid="ta-fleet-maintenance-section">
          <div className="ta-card-head-row">
            <div className="ta-card-title">{t('fleet.maintenanceTitle')}</div>
            <div className="ta-chip-row">
              <Button
                variant="outline"
                size="sm"
                icon={<IconRefreshOutlineRegular size={12} />}
                onClick={() => void onInspectMergeStack()}
              >
                {t('fleet.mergeInspectBtn')}
              </Button>
              <Button
                variant="primary"
                size="sm"
                data-testid="ta-fleet-merge-stack-btn"
                disabled={mergingStack || !mergeQueue.some((e) => e.readiness === 'ready')}
                onClick={() => void handleMergeStack()}
              >
                {t('fleet.mergeStackBtn')}
              </Button>
            </div>
          </div>

          {visibleAudits.length === 0 ? (
            <div className="ta-empty-hint">{t('fleet.noGcAudits')}</div>
          ) : (
            <div className="ta-gc-grid">
              {visibleAudits.map((audit) => (
                <GcAuditCard
                  key={audit.auditId}
                  audit={audit}
                  projectName={projectNameById.get(audit.projectId) ?? audit.projectId}
                  t={t}
                  onAuditNow={async (projectId) => {
                    await onRunGcAudit(projectId);
                  }}
                  onConfirmCleanup={onConfirmGcCleanup}
                  onDismiss={onDismissGcAudit}
                />
              ))}
            </div>
          )}

          <div className="ta-divider" />
          <div className="ta-subhead-inline">{t('fleet.mergeQueueTitle')}</div>
          {mergeError && <div className="ta-form-error">{mergeError}</div>}
          {mergeQueue.length === 0 ? (
            <div className="ta-empty-hint">{t('fleet.noMergeTasks')}</div>
          ) : (
            <div className="ta-merge-list" data-testid="ta-fleet-merge-queue">
              {mergeQueue.map((entry) => {
                const chosenReviewer = reviewTargets[entry.taskId] ?? '';
                const canReview = entry.status !== 'merged' && entry.readiness !== 'ready' && entry.readiness !== 'locked';
                return (
                  <div key={entry.taskId} className="ta-merge-row" data-testid={`ta-merge-item-${entry.taskId}`}>
                    <div className="ta-merge-info">
                      <div className="ta-merge-title-line">
                        <strong>{entry.title}</strong>
                        <Tag tone={mergeTone(entry.readiness)}>{entry.readiness}</Tag>
                        {entry.blindReviewVerified && entry.reviewVerdict === 'approved' && (
                          <Tag tone="success">{t('fleet.verifiedBadge')}</Tag>
                        )}
                      </div>
                      <div className="ta-mono-muted">
                        {entry.projectSlug} · {entry.branch ?? 'detached'} → {entry.baseBranch}
                        {entry.headSha ? ` · ${entry.headSha.slice(0, 7)}` : ''}
                        {entry.recordedPatchId ? ` · patch:${entry.recordedPatchId.slice(0, 8)}` : ''}
                        {entry.mergeCommitSha ? ` · merged:${entry.mergeCommitSha.slice(0, 7)}` : ''}
                      </div>
                      {entry.conflictFiles.length > 0 && (
                        <div className="ta-form-error">Conflict: {entry.conflictFiles.join(', ')}</div>
                      )}
                    </div>
                    <div className="ta-chip-row">
                      {canReview && (
                        <>
                          {remoteDispatchTargets.length > 0 && (
                            <select
                              className="ta-select ta-select-compact"
                              value={chosenReviewer}
                              onChange={(e) =>
                                setReviewTargets((prev) => ({ ...prev, [entry.taskId]: e.target.value }))
                              }
                            >
                              <option value="">{t('fleet.remoteTargetLocal')}</option>
                              {remoteDispatchTargets.map((peer) => (
                                <option key={peer.peerId} value={peer.peerId}>
                                  {peer.displayName}
                                </option>
                              ))}
                            </select>
                          )}
                          <button
                            type="button"
                            className="ta-mini-btn"
                            onClick={() => void onTriggerBlindReview(entry.taskId, chosenReviewer || undefined)}
                          >
                            {t('fleet.blindReview')}
                          </button>
                        </>
                      )}
                      {entry.readiness === 'ready' && (
                        <button
                          type="button"
                          className="ta-mini-btn ta-primary"
                          data-testid={`ta-merge-btn-${entry.taskId}`}
                          onClick={() => void handleMergeOne(entry.taskId)}
                        >
                          {t('fleet.mergeTaskBtn')}
                        </button>
                      )}
                      <button
                        type="button"
                        className="ta-mini-btn"
                        onClick={() => onJumpToTask(entry.roomId, entry.taskId)}
                      >
                        {t('fleet.openTask')}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
