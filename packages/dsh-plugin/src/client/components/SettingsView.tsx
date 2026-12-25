import { useEffect, useState } from 'react';
import {
  Button,
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCopyOutlineRegular,
  IconGlobeOutlineRegular,
  IconLinkOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  Input,
  StateDot,
  Tag,
  writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives/client';
import type {
  DiscoveredPeer,
  NodeAgentSettings,
  NodePermissionPreset,
  PlaybookListResult,
  TailAgentStateSnapshot,
} from '../../shared/api.ts';
import type { TailAgentLocaleKey } from '../locales.ts';
import type { ConnectionStatus } from '../transport.ts';
import { formatDurationMMSS, formatTemplate, isDiscoveredPeerMatched } from '../utils.ts';

interface SettingsViewProps {
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly connectionStatus: ConnectionStatus;
  readonly playbooks: PlaybookListResult | null;
  readonly t: (key: TailAgentLocaleKey, vars?: Readonly<Record<string, string | number>>) => string;
  readonly onUpdateProfile: (displayName: string, agentHandle: string) => Promise<void>;
  readonly onUpdateNodeSettings: (patch: Partial<NodeAgentSettings>) => Promise<void>;
  readonly onQuickGenerateCode: () => void;
  readonly onOpenPairing: (tab: 'lan' | 'tailnet', prefillEndpoint?: string) => void;
  readonly onOpenJoinLanRoom: () => void;
  readonly onMatchTailnet: (endpoint: string, peerLabel?: string) => void;
  readonly onApprovePending: (peerId: string) => void;
  readonly onRequestDismatch: (peerId: string, name: string) => void;
  readonly onRefreshPlaybooks: () => Promise<void>;
  readonly onCopied: () => void;
}

const PERMISSION_PRESETS: readonly NodePermissionPreset[] = [
  'read-only',
  'workspace-write',
  'danger-full-access',
];

export function SettingsView({
  snapshot,
  connectionStatus,
  playbooks,
  t,
  onUpdateProfile,
  onUpdateNodeSettings,
  onQuickGenerateCode,
  onOpenPairing,
  onOpenJoinLanRoom,
  onMatchTailnet,
  onApprovePending,
  onRequestDismatch,
  onRefreshPlaybooks,
  onCopied,
}: SettingsViewProps) {
  const [displayName, setDisplayName] = useState(snapshot?.self.displayName ?? '');
  const [agentHandle, setAgentHandle] = useState(snapshot?.self.agentHandle ?? '');
  const [savingProfile, setSavingProfile] = useState(false);

  const [wsRoot, setWsRoot] = useState(snapshot?.nodeSettings?.defaultWorkspaceRoot ?? '');
  const [permPreset, setPermPreset] = useState<NodePermissionPreset>(
    snapshot?.nodeSettings?.permissionPreset ?? 'workspace-write',
  );
  const [mouthProvider, setMouthProvider] = useState(snapshot?.nodeSettings?.mouthProvider ?? '');
  const [mouthModel, setMouthModel] = useState(snapshot?.nodeSettings?.mouthModel ?? '');
  const [brainCli, setBrainCli] = useState(snapshot?.nodeSettings?.brainCli ?? 'agy');
  const [brainModel, setBrainModel] = useState(snapshot?.nodeSettings?.brainModel ?? 'gemini-4-neon-high');
  const [handCli, setHandCli] = useState(snapshot?.nodeSettings?.handCli ?? 'agy');
  const [handModel, setHandModel] = useState(snapshot?.nodeSettings?.handModel ?? 'gemini-4-neon-high');
  const [savingDefaults, setSavingDefaults] = useState(false);

  const [pbFilter, setPbFilter] = useState('');
  const [tombstonesOpen, setTombstonesOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!snapshot) return;
    setDisplayName(snapshot.self.displayName);
    setAgentHandle(snapshot.self.agentHandle);
  }, [snapshot?.self.displayName, snapshot?.self.agentHandle]);

  useEffect(() => {
    if (!snapshot?.nodeSettings) return;
    setWsRoot(snapshot.nodeSettings.defaultWorkspaceRoot);
    setPermPreset(snapshot.nodeSettings.permissionPreset);
    setMouthProvider(snapshot.nodeSettings.mouthProvider);
    setMouthModel(snapshot.nodeSettings.mouthModel);
    setBrainCli(snapshot.nodeSettings.brainCli);
    setBrainModel(snapshot.nodeSettings.brainModel);
    setHandCli(snapshot.nodeSettings.handCli);
    setHandModel(snapshot.nodeSettings.handModel);
  }, [
    snapshot?.nodeSettings?.defaultWorkspaceRoot,
    snapshot?.nodeSettings?.permissionPreset,
    snapshot?.nodeSettings?.mouthProvider,
    snapshot?.nodeSettings?.mouthModel,
    snapshot?.nodeSettings?.brainCli,
    snapshot?.nodeSettings?.brainModel,
    snapshot?.nodeSettings?.handCli,
    snapshot?.nodeSettings?.handModel,
  ]);

  const activeCode = snapshot?.activeCodes.at(-1) ?? null;
  const activeInvite = snapshot?.roomInvites?.[0] ?? null;
  const earliestInviteExpiry =
    snapshot && snapshot.roomInvites && snapshot.roomInvites.length > 0
      ? Math.min(...snapshot.roomInvites.map((inv) => inv.expiresAt))
      : null;

  useEffect(() => {
    if (!activeCode && !earliestInviteExpiry) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [activeCode?.code, activeCode?.expiresAt, earliestInviteExpiry]);

  const secsLeft = activeCode ? Math.max(0, Math.round((activeCode.expiresAt - nowMs) / 1000)) : 0;
  const inviteSecsLeft = earliestInviteExpiry ? Math.max(0, Math.ceil((earliestInviteExpiry - nowMs) / 1000)) : 0;
  const lanStealth = !activeInvite || inviteSecsLeft <= 0;
  const connDotState =
    connectionStatus === 'live' ? 'done' : connectionStatus === 'connecting' ? 'ongoing' : 'warning';

  const matchedPeers = snapshot?.peers ?? [];
  const discoveredFiltered: DiscoveredPeer[] = (snapshot?.discovered ?? []).filter((d) => {
    if (d.peerId && d.peerId === snapshot?.self.peerId) return false;
    if (isDiscoveredPeerMatched(d, matchedPeers)) return false;
    return true;
  });

  const filteredPlaybooks = (playbooks?.playbooks ?? []).filter((pb) => {
    const q = pbFilter.trim().toLowerCase();
    if (!q) return true;
    return (
      pb.name.toLowerCase().includes(q) ||
      pb.title.toLowerCase().includes(q) ||
      pb.category.toLowerCase().includes(q) ||
      pb.summary.toLowerCase().includes(q)
    );
  });

  const handleSaveIdentity = async () => {
    if (!displayName.trim() || !agentHandle.trim()) return;
    setSavingProfile(true);
    try {
      await onUpdateProfile(displayName.trim(), agentHandle.trim());
    } finally {
      setSavingProfile(false);
    }
  };

  const handleSaveDefaults = async () => {
    setSavingDefaults(true);
    try {
      await onUpdateNodeSettings({
        defaultWorkspaceRoot: wsRoot.trim(),
        permissionPreset: permPreset,
        mouthProvider: mouthProvider.trim(),
        mouthModel: mouthModel.trim(),
        brainCli: brainCli.trim() || 'agy',
        brainModel: brainModel.trim() || 'gemini-4-neon-high',
        handCli: handCli.trim() || 'agy',
        handModel: handModel.trim() || 'gemini-4-neon-high',
      });
    } finally {
      setSavingDefaults(false);
    }
  };

  const handleCopyCode = () => {
    if (!activeCode) return;
    void writeClipboard(activeCode.code).then((ok) => {
      if (ok) onCopied();
    });
  };

  return (
    <main className="ta-subpage" data-testid="ta-settings-view">
      <div className="ta-subpage-inner">
        <div className="ta-subpage-header">
          <div>
            <h1 className="ta-subpage-title">{t('settings.title')}</h1>
            <p className="ta-subpage-subtitle">{t('settings.subtitle')}</p>
          </div>
          <div className="ta-chip-row">
            <Tag tone={connectionStatus === 'live' ? 'success' : 'warning'}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <StateDot state={connDotState} size={6} />
                {connectionStatus === 'live'
                  ? t('status.live')
                  : connectionStatus === 'connecting'
                    ? t('status.connecting')
                    : t('status.reconnecting')}
              </span>
            </Tag>
            {snapshot && (
              <Tag tone={snapshot.tailnet.available ? 'info' : 'neutral'}>
                {snapshot.tailnet.available
                  ? t('status.tailnetReady')
                  : formatTemplate(t('status.tailnetState'), { state: snapshot.tailnet.backendState })}
              </Tag>
            )}
            {snapshot && (
              <span data-testid="ta-lan-stealth-badge">
                <Tag tone={lanStealth ? 'neutral' : 'warning'}>
                  {lanStealth
                    ? t('status.lanStealth')
                    : formatTemplate(t('status.lanInviteOpen'), { time: formatDurationMMSS(inviteSecsLeft) })}
                </Tag>
              </span>
            )}
          </div>
        </div>

        {/* 1. Identity */}
        <section className="ta-card">
          <div className="ta-card-title">{t('settings.identityTitle')}</div>
          <div className="ta-form-two-col">
            <div className="ta-field">
              <label className="ta-field-label" htmlFor="ta-set-display-name">{t('modal.profile.displayNameLabel')}</label>
              <Input
                id="ta-set-display-name"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
              />
            </div>
            <div className="ta-field">
              <label className="ta-field-label" htmlFor="ta-set-handle">{t('modal.profile.agentHandleLabel')}</label>
              <Input
                id="ta-set-handle"
                value={agentHandle}
                onChange={(e) => setAgentHandle(e.target.value)}
              />
            </div>
          </div>
          <div className="ta-card-footer-row">
            <span className="ta-mono-muted">
              {snapshot ? `${snapshot.self.peerId} · :${snapshot.self.peerPort} · v${snapshot.self.pluginVersion ?? '0.6.0'}` : ''}
            </span>
            <Button
              variant="primary"
              size="sm"
              disabled={savingProfile || !displayName.trim() || !agentHandle.trim()}
              onClick={() => void handleSaveIdentity()}
            >
              {t('modal.profile.save')}
            </Button>
          </div>
        </section>

        {/* 2. Permissions & Model Defaults */}
        <section className="ta-card">
          <div className="ta-card-title">{t('settings.defaultsTitle')}</div>
          <p className="ta-card-desc">{t('settings.defaultsDesc')}</p>

          <div className="ta-field">
            <label className="ta-field-label" htmlFor="ta-set-ws-root">{t('settings.workspaceRootLabel')}</label>
            <Input
              id="ta-set-ws-root"
              data-testid="ta-settings-ws-root"
              value={wsRoot}
              placeholder={t('settings.workspaceRootPlaceholder')}
              onChange={(e) => setWsRoot(e.target.value)}
            />
          </div>

          <div className="ta-field">
            <span className="ta-field-label">{t('settings.permissionPresetLabel')}</span>
            <div className="ta-seg-row">
              {PERMISSION_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  data-testid={`ta-perm-${preset}`}
                  className={`ta-seg-btn${permPreset === preset ? ' ta-active' : ''}`}
                  onClick={() => setPermPreset(preset)}
                >
                  {preset}
                </button>
              ))}
            </div>
          </div>

          <div className="ta-form-two-col">
            <div className="ta-field">
              <label className="ta-field-label" htmlFor="ta-set-mouth-provider">{t('settings.mouthProviderLabel')}</label>
              <Input
                id="ta-set-mouth-provider"
                value={mouthProvider}
                placeholder="deepseek-official"
                onChange={(e) => setMouthProvider(e.target.value)}
              />
            </div>
            <div className="ta-field">
              <label className="ta-field-label" htmlFor="ta-set-mouth-model">{t('settings.mouthModelLabel')}</label>
              <Input
                id="ta-set-mouth-model"
                data-testid="ta-settings-mouth-model"
                value={mouthModel}
                placeholder={t('settings.mouthModelPlaceholder')}
                onChange={(e) => setMouthModel(e.target.value)}
              />
            </div>
          </div>

          <div className="ta-form-two-col">
            <div className="ta-field">
              <label className="ta-field-label" htmlFor="ta-set-brain-model">{t('settings.brainModelLabel')}</label>
              <div className="ta-inline-pair">
                <Input value={brainCli} onChange={(e) => setBrainCli(e.target.value)} />
                <Input id="ta-set-brain-model" value={brainModel} onChange={(e) => setBrainModel(e.target.value)} />
              </div>
            </div>
            <div className="ta-field">
              <label className="ta-field-label" htmlFor="ta-set-hand-model">{t('settings.handModelLabel')}</label>
              <div className="ta-inline-pair">
                <Input value={handCli} onChange={(e) => setHandCli(e.target.value)} />
                <Input id="ta-set-hand-model" value={handModel} onChange={(e) => setHandModel(e.target.value)} />
              </div>
            </div>
          </div>

          <div className="ta-card-footer-row">
            <span className="ta-mono-muted">
              {snapshot?.handRunners?.length
                ? formatTemplate(t('fleet.settingsRunners'), { runners: snapshot.handRunners.join(', ') })
                : ''}
            </span>
            <Button
              variant="primary"
              size="sm"
              data-testid="ta-settings-save-defaults"
              disabled={savingDefaults}
              onClick={() => void handleSaveDefaults()}
            >
              {t('settings.saveDefaults')}
            </Button>
          </div>
        </section>

        {/* 3. Peers & Pairing (migrated cleanly from SidebarPane) */}
        <section className="ta-card" data-testid="ta-settings-peers">
          <div className="ta-card-title">{t('settings.peersTitle')}</div>
          <div className="ta-pair-actions ta-pair-actions-wide">
            <button type="button" className="ta-pair-chip-btn" data-testid="ta-quick-pair-code-btn" onClick={onQuickGenerateCode}>
              <IconLinkOutlineRegular size={12} />
              <span>{t('sidebar.pairCode')}</span>
            </button>
            <button type="button" className="ta-pair-chip-btn" data-testid="ta-open-lan-join-btn" onClick={() => onOpenPairing('lan')}>
              <IconPlusOutlineRegular size={12} />
              <span>{t('sidebar.joinLan')}</span>
            </button>
            <button type="button" className="ta-pair-chip-btn" data-testid="ta-open-tailnet-btn" onClick={() => onOpenPairing('tailnet')}>
              <IconGlobeOutlineRegular size={12} />
              <span>{t('sidebar.tailnetAdd')}</span>
            </button>
            <button type="button" className="ta-pair-chip-btn" data-testid="ta-join-lan-room-btn" onClick={onOpenJoinLanRoom}>
              <IconLinkOutlineRegular size={12} />
              <span>{t('sidebar.joinLanRoom')}</span>
            </button>
          </div>

          {activeCode && secsLeft > 0 && (
            <div className="ta-active-code-card" data-testid="ta-sidebar-active-code">
              <div className="ta-active-code-top">
                <span className="ta-active-code-digits">{activeCode.code}</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <span className="ta-active-code-ttl">
                    {formatTemplate(t('sidebar.codeCountdown'), { secs: secsLeft })}
                  </span>
                  <button type="button" className="ta-icon-btn" aria-label={t('common.copy')} onClick={handleCopyCode}>
                    <IconCopyOutlineRegular size={12} />
                  </button>
                </div>
              </div>
            </div>
          )}

          {snapshot && snapshot.pendingMatches.length > 0 && (
            <div className="ta-settings-list-block">
              <div className="ta-subhead">{t('sidebar.pending')}</div>
              {snapshot.pendingMatches.map((p) => (
                <div key={p.peerId} className="ta-peer-card">
                  <div className="ta-peer-card-head">
                    <span className="ta-peer-card-name">
                      <StateDot state={p.tombstoned ? 'error' : 'warning'} size={7} />
                      <span>{p.displayName}</span>
                    </span>
                    <Tag tone={p.tombstoned ? 'danger' : 'warning'}>
                      {p.tombstoned ? t('sidebar.dismatchedBadge') : t('sidebar.pendingBadge')}
                    </Tag>
                  </div>
                  <div className="ta-peer-card-meta">@{p.agentHandle} · {p.tailscaleLogin || p.endpoint}</div>
                  <div className="ta-peer-card-actions">
                    <button type="button" className="ta-mini-btn ta-primary" onClick={() => onApprovePending(p.peerId)}>
                      {t('sidebar.approve')}
                    </button>
                    <button type="button" className="ta-mini-btn ta-danger" onClick={() => onRequestDismatch(p.peerId, p.displayName)}>
                      {t('sidebar.block')}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="ta-settings-list-block">
            <div className="ta-subhead">{t('sidebar.matched')}</div>
            {!snapshot || snapshot.peers.length === 0 ? (
              <div className="ta-empty-hint">{t('sidebar.noMatched')}</div>
            ) : (
              snapshot.peers.map((p) => {
                const trustLabel =
                  p.trustSource === 'lan-code'
                    ? t('sidebar.lan')
                    : p.sameAccount
                      ? t('sidebar.sameAccount')
                      : t('sidebar.shared');
                return (
                  <div key={p.peerId} className="ta-peer-card" data-testid={`ta-peer-${p.peerId}`}>
                    <div className="ta-peer-card-head">
                      <span className="ta-peer-card-name">
                        <StateDot state={p.connected ? 'done' : 'idle'} size={7} />
                        <span>{p.displayName}</span>
                      </span>
                      <Tag tone={p.trustSource === 'lan-code' ? 'neutral' : p.sameAccount ? 'info' : 'warning'}>
                        {trustLabel}
                      </Tag>
                    </div>
                    <div className="ta-peer-card-meta">
                      @{p.agentHandle} · {p.connected ? t('common.online') : t('common.offline')}
                    </div>
                    <div className="ta-peer-card-actions">
                      <button type="button" className="ta-mini-btn ta-danger" onClick={() => onRequestDismatch(p.peerId, p.displayName)}>
                        {t('sidebar.dismatch')}
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div className="ta-settings-list-block">
            <div className="ta-subhead">{t('sidebar.discovered')}</div>
            {discoveredFiltered.length === 0 ? (
              <div className="ta-empty-hint">{t('sidebar.noDiscovered')}</div>
            ) : (
              discoveredFiltered.map((d) => {
                const endpoint = `${d.host}:${d.port}`;
                const isTailnet = d.source === 'tailnet';
                const badgeText = isTailnet
                  ? (d.sameAccount ? t('sidebar.sameAccount') : t('sidebar.shared'))
                  : d.source === 'lan-mdns'
                    ? t('sidebar.lan')
                    : 'manual';
                const dotState = isTailnet ? (d.tailagentReachable ? 'done' : d.online ? 'warning' : 'idle') : 'done';
                return (
                  <div key={d.key} className="ta-peer-card" data-testid={`ta-discovered-${d.key}`}>
                    <div className="ta-peer-card-head">
                      <span className="ta-peer-card-name">
                        <StateDot state={dotState} size={7} />
                        <span>{d.displayName}</span>
                      </span>
                      <Tag tone={isTailnet && d.sameAccount ? 'info' : 'neutral'}>{badgeText}</Tag>
                    </div>
                    <div className="ta-peer-card-meta">
                      {endpoint}{d.agentHandle ? ` · @${d.agentHandle}` : ''}
                    </div>
                    <div className="ta-peer-card-actions">
                      {isTailnet && d.tailagentReachable ? (
                        <button type="button" className="ta-mini-btn ta-primary" onClick={() => onMatchTailnet(endpoint, d.displayName)}>
                          {t('sidebar.match')}
                        </button>
                      ) : isTailnet ? (
                        <span className="ta-peer-status-hint">
                          {d.online ? formatTemplate(t('sidebar.tailagentNotRunning'), { port: d.port }) : t('common.offline')}
                        </span>
                      ) : (
                        <button type="button" className="ta-mini-btn" onClick={() => onOpenPairing('lan', endpoint)}>
                          {t('sidebar.joinWithCode')}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {snapshot && snapshot.tombstones.length > 0 && (
            <div style={{ marginTop: 8 }}>
              <button type="button" className="ta-collapse-btn" onClick={() => setTombstonesOpen((v) => !v)}>
                {tombstonesOpen ? <IconChevronDownOutlineRegular size={12} /> : <IconChevronRightOutlineRegular size={12} />}
                <span>{formatTemplate(t('sidebar.tombstones'), { count: snapshot.tombstones.length })}</span>
              </button>
              {tombstonesOpen && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}>
                  <div className="ta-empty-hint">{t('sidebar.tombstoneHint')}</div>
                  {snapshot.tombstones.map((tb) => (
                    <div key={tb.peerId} className="ta-tombstone-row">
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 4 }}>
                        <span className="ta-mono-muted">{tb.peerId}</span>
                        <Tag tone="danger">{t('sidebar.dismatchedBadge')}</Tag>
                      </div>
                      <div style={{ opacity: 0.8 }}>{tb.reason}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>

        {/* 4. Playbooks */}
        <section className="ta-card" data-testid="ta-settings-playbooks">
          <div className="ta-card-head-row">
            <div>
              <div className="ta-card-title">{t('settings.playbooksTitle')}</div>
              <div className="ta-card-desc">
                {playbooks?.available ?? snapshot?.playbooksSummary?.available
                  ? formatTemplate(t('settings.playbooksAvailable'), {
                      count: playbooks?.count ?? snapshot?.playbooksSummary?.count ?? 0,
                    })
                  : t('settings.playbooksUnavailable')}
              </div>
            </div>
            <Button
              variant="outline"
              size="sm"
              icon={<IconRefreshOutlineRegular size={13} />}
              onClick={() => void onRefreshPlaybooks()}
            >
              {t('common.refresh')}
            </Button>
          </div>

          {playbooks?.available && (
            <>
              <Input
                value={pbFilter}
                placeholder={t('settings.playbooksFilterPlaceholder')}
                onChange={(e) => setPbFilter(e.target.value)}
              />
              <div className="ta-playbook-list">
                {filteredPlaybooks.map((pb) => (
                  <div key={pb.name} className="ta-playbook-row">
                    <div className="ta-playbook-row-head">
                      <strong>{pb.name}</strong>
                      <span className="ta-mono-muted">{pb.category}</span>
                      <div className="ta-chip-row" style={{ marginLeft: 'auto' }}>
                        <Tag tone={pb.classification.mutationMode === 'read-only' ? 'info' : 'warning'}>
                          {pb.classification.mutationMode}
                        </Tag>
                        <Tag tone="neutral">{pb.classification.workspacePolicy}</Tag>
                      </div>
                    </div>
                    <div className="ta-playbook-row-desc">{pb.title} — {pb.summary}</div>
                  </div>
                ))}
              </div>
            </>
          )}
        </section>
      </div>
    </main>
  );
}
