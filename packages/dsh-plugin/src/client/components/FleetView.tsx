import { useState } from 'react';
import {
  Button,
  IconFolderOpenOutlineRegular,
  IconRefreshOutlineRegular,
  Input,
  StateDot,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives/client';
import type { FleetNodeSummary, FleetSnapshot, TailAgentStateSnapshot, TaskRecord } from '../../shared/api.ts';
import type { TailAgentLocaleKey } from '../locales.ts';
import { formatTemplate } from '../utils.ts';

interface FleetViewProps {
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly fleet: FleetSnapshot | null;
  readonly t: (key: TailAgentLocaleKey, vars?: Readonly<Record<string, string | number>>) => string;
  readonly onRefresh: () => void;
  readonly onRegisterRepo: (path: string) => Promise<void>;
  readonly onRefreshProject: (projectId: string) => Promise<void>;
  readonly onJumpToTask: (roomId: string, taskId: string) => void;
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
  };
}

export function FleetView({
  snapshot,
  fleet,
  t,
  onRefresh,
  onRegisterRepo,
  onRefreshProject,
  onJumpToTask,
}: FleetViewProps) {
  const [repoPath, setRepoPath] = useState(snapshot?.nodeSettings?.defaultWorkspaceRoot ?? '');
  const [registering, setRegistering] = useState(false);
  const [regError, setRegError] = useState<string | null>(null);

  const effectiveFleet = fleet ?? buildFallbackFleet(snapshot);
  const allTasks = Object.values(snapshot?.tasksByRoom ?? {}).flat();
  const roomNameById = new Map((snapshot?.rooms ?? []).map((r) => [r.roomId, r.name]));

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

  return (
    <main className="ta-subpage" data-testid="ta-fleet-view">
      <div className="ta-subpage-inner">
        <div className="ta-subpage-header">
          <div>
            <h1 className="ta-subpage-title">{t('fleet.title')}</h1>
            <p className="ta-subpage-subtitle">{t('fleet.subtitle')}</p>
          </div>
          <Button variant="outline" size="sm" icon={<IconRefreshOutlineRegular size={13} />} onClick={onRefresh}>
            {t('common.refresh')}
          </Button>
        </div>

        <div className="ta-info-banner">
          <span>{t('fleet.m2Hint')}</span>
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
                    {node.pluginVersion && <Tag tone="neutral">v{node.pluginVersion}</Tag>}
                  </div>
                </div>

                {node.settings && (
                  <div className="ta-chip-row">
                    <Tag tone="neutral">{t('fleet.modelMouth')}: {node.settings.mouthModel || 'auto'}</Tag>
                    <Tag tone="neutral">{t('fleet.modelBrain')}: {node.settings.brainModel}</Tag>
                    <Tag tone="neutral">{t('fleet.modelHand')}: {node.settings.handModel}</Tag>
                    <Tag tone="warning">{node.settings.permissionPreset}</Tag>
                  </div>
                )}

                <div className="ta-stat-row">
                  <div className="ta-stat-box">
                    <span className="ta-stat-num">{node.taskCounts.drafting}</span>
                    <span className="ta-stat-label">{t('fleet.statDraft')}</span>
                  </div>
                  <div className="ta-stat-box">
                    <span className="ta-stat-num">{node.taskCounts.queued}</span>
                    <span className="ta-stat-label">{t('fleet.statQueued')}</span>
                  </div>
                  <div className="ta-stat-box">
                    <span className="ta-stat-num">{node.taskCounts.running}</span>
                    <span className="ta-stat-label">{t('fleet.statRunning')}</span>
                  </div>
                  <div className="ta-stat-box">
                    <span className="ta-stat-num">{node.taskCounts.done}</span>
                    <span className="ta-stat-label">{t('fleet.statDone')}</span>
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
                          return (
                            <div key={project.projectId} className="ta-project-block">
                              <div className="ta-project-head">
                                <span className="ta-project-name">
                                  <IconFolderOpenOutlineRegular size={13} />
                                  <strong>{project.name}</strong>
                                  <span className="ta-mono-muted">{project.defaultBranch}</span>
                                </span>
                                <button
                                  type="button"
                                  className="ta-mini-btn"
                                  onClick={() => void onRefreshProject(project.projectId)}
                                >
                                  {t('fleet.refreshProject')}
                                </button>
                              </div>
                              <div className="ta-project-ws-list">
                                {wsList.map((ws) => (
                                  <div key={ws.workspaceId} className="ta-project-ws-row">
                                    <Tag tone={ws.kind === 'main' ? 'info' : 'warning'}>{ws.kind}</Tag>
                                    <span className="ta-mono-muted">{ws.branch ?? 'detached'}</span>
                                    {ws.isDirty && (
                                      <Tag tone="warning">
                                        {formatTemplate(t('sidebar.wsDirty'), { count: ws.dirtyCount })}
                                      </Tag>
                                    )}
                                    <span className="ta-ws-path-ellipsis" title={ws.path}>{ws.path}</span>
                                  </div>
                                ))}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {(node.handSessions ?? []).length > 0 && (
                      <>
                        <div className="ta-subhead-inline">{t('fleet.handSessions')}</div>
                        <div className="ta-fleet-task-list" data-testid="ta-fleet-hand-sessions">
                          {(node.handSessions ?? []).slice(0, 8).map((hs) => (
                            <div key={hs.handSessionId} className="ta-fleet-task-row">
                              <div className="ta-fleet-task-info">
                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                  <StateDot state={hs.status === 'running' ? 'ongoing' : 'done'} size={6} />
                                  <strong>{hs.runnerKind} · {hs.role}</strong>
                                  <span className="ta-mono-muted">{hs.model}</span>
                                </span>
                                <span className="ta-mono-muted">
                                  {hs.handSessionId.slice(0, 10)}
                                  {hs.externalConvId ? ` · conv:${hs.externalConvId.slice(0, 8)}` : ''}
                                  {` · ${hs.turnCount} turns`}
                                </span>
                              </div>
                              <Tag tone={hs.status === 'running' ? 'warning' : 'neutral'}>{hs.status}</Tag>
                            </div>
                          ))}
                        </div>
                      </>
                    )}

                    {nodeTasks.length > 0 && (
                      <>
                        <div className="ta-subhead-inline">{t('fleet.recentTasks')}</div>
                        <div className="ta-fleet-task-list">
                          {nodeTasks.slice(0, 8).map((task) => (
                            <div key={task.taskId} className="ta-fleet-task-row">
                              <div className="ta-fleet-task-info">
                                <strong>{task.title}</strong>
                                <span className="ta-mono-muted">
                                  #{roomNameById.get(task.roomId) ?? 'room'} · {task.playbookName} · rev {task.currentRev}
                                </span>
                              </div>
                              <div className="ta-chip-row">
                                <Tag tone={task.status === 'queued' ? 'info' : task.status === 'cancelled' ? 'danger' : 'neutral'}>
                                  {task.status}
                                </Tag>
                                <button
                                  type="button"
                                  className="ta-mini-btn"
                                  onClick={() => onJumpToTask(task.roomId, task.taskId)}
                                >
                                  {t('fleet.openTask')}
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      </>
                    )}
                  </>
                ) : (
                  <div className="ta-empty-hint">
                    {formatTemplate(t('fleet.sharedRooms'), { count: node.roomCount })} · {node.online ? t('common.online') : t('common.offline')}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      </div>
    </main>
  );
}
