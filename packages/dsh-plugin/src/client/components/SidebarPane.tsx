import { useEffect, useState } from 'react';
import {
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
  IconCopyOutlineRegular,
  IconEditOutlineRegular,
  IconGlobeOutlineRegular,
  IconLinkOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  StateDot,
  Tag,
  Tooltip,
  writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives/client';
import type { DiscoveredPeer, TailAgentStateSnapshot } from '../../shared/api.ts';
import type { TailAgentLocaleKey } from '../locales.ts';
import type { ConnectionStatus } from '../transport.ts';
import { formatDurationMMSS, formatTemplate, isDiscoveredPeerMatched } from '../utils.ts';

interface SidebarPaneProps {
  readonly open: boolean;
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly connectionStatus: ConnectionStatus;
  readonly selectedRoomId: string | null;
  readonly unreadByRoom: Readonly<Record<string, number>>;
  readonly t: (key: TailAgentLocaleKey, vars?: Readonly<Record<string, string | number>>) => string;
  readonly onCloseMobile: () => void;
  readonly onSelectRoom: (roomId: string) => void;
  readonly onRefresh: () => void;
  readonly onOpenEditProfile: () => void;
  readonly onOpenCreateRoom: () => void;
  readonly onOpenJoinLanRoom: () => void;
  readonly onOpenPairing: (tab: 'lan' | 'tailnet', prefillEndpoint?: string) => void;
  readonly onQuickGenerateCode: () => void;
  readonly onMatchTailnet: (endpoint: string, peerLabel?: string) => void;
  readonly onApprovePending: (peerId: string) => void;
  readonly onRequestDismatch: (peerId: string, name: string) => void;
  readonly onCopied: () => void;
}

export function SidebarPane({
  open,
  snapshot,
  connectionStatus,
  selectedRoomId,
  unreadByRoom,
  t,
  onCloseMobile,
  onSelectRoom,
  onRefresh,
  onOpenEditProfile,
  onOpenCreateRoom,
  onOpenJoinLanRoom,
  onOpenPairing,
  onQuickGenerateCode,
  onMatchTailnet,
  onApprovePending,
  onRequestDismatch,
  onCopied,
}: SidebarPaneProps) {
  const [tombstonesOpen, setTombstonesOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const activeCode = snapshot?.activeCodes.at(-1) ?? null;
  const activeInvite = snapshot?.roomInvites?.[0] ?? null;
  const earliestInviteExpiry = snapshot && snapshot.roomInvites && snapshot.roomInvites.length > 0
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
  const connLabel =
    connectionStatus === 'live'
      ? t('status.live')
      : connectionStatus === 'connecting'
        ? t('status.connecting')
        : t('status.reconnecting');

  const matchedPeers = snapshot?.peers ?? [];
  const discoveredFiltered: DiscoveredPeer[] = (snapshot?.discovered ?? []).filter((d) => {
    if (d.peerId && d.peerId === snapshot?.self.peerId) return false;
    if (isDiscoveredPeerMatched(d, matchedPeers)) return false;
    return true;
  });

  const handleCopyCode = () => {
    if (!activeCode) return;
    void writeClipboard(activeCode.code).then((ok) => {
      if (ok) onCopied();
    });
  };

  return (
    <aside className={`ta-left${open ? ' ta-open' : ''}`} aria-label={t('nav.title')}>
      <div className="ta-self-header">
        <div className="ta-self-identity">
          <button
            type="button"
            className="ta-self-identity-trigger"
            title={t('sidebar.editProfile')}
            onClick={onOpenEditProfile}
          >
            <div className="ta-self-title-row">
              <span className="ta-self-title">{snapshot?.self.displayName ?? 'TailAgent'}</span>
            </div>
            <div className="ta-self-meta">
              {snapshot
                ? `@${snapshot.self.agentHandle} · :${snapshot.self.peerPort}`
                : t('common.loading')}
            </div>
          </button>
          <div className="ta-self-badges">
            <Tag tone={connectionStatus === 'live' ? 'success' : 'warning'}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <StateDot state={connDotState} size={6} />
                {connLabel}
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
        <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
          <Tooltip label={t('sidebar.editProfile')} side="bottom">
            <button
              type="button"
              className="ta-icon-btn"
              data-testid="ta-edit-profile-btn"
              aria-label={t('sidebar.editProfile')}
              onClick={onOpenEditProfile}
            >
              <IconEditOutlineRegular size={14} />
            </button>
          </Tooltip>
          <Tooltip label={t('common.refresh')} side="bottom">
            <button type="button" className="ta-icon-btn" aria-label={t('common.refresh')} onClick={onRefresh}>
              <IconRefreshOutlineRegular size={14} />
            </button>
          </Tooltip>
          <button
            type="button"
            className="ta-icon-btn ta-mobile-menu-btn"
            aria-label={t('common.close')}
            onClick={onCloseMobile}
          >
            <IconCloseOutlineRegular size={14} />
          </button>
        </div>
      </div>

      <div className="ta-left-scroll">
        {/* Rooms */}
        <section className="ta-section">
          <div className="ta-section-head">
            <span>{t('sidebar.rooms')}</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
              <Tooltip label={t('sidebar.joinLanRoom')} side="right">
                <button
                  type="button"
                  className="ta-icon-btn"
                  data-testid="ta-join-lan-room-btn"
                  aria-label={t('sidebar.joinLanRoom')}
                  onClick={onOpenJoinLanRoom}
                >
                  <IconLinkOutlineRegular size={13} />
                </button>
              </Tooltip>
              <Tooltip label={t('sidebar.createRoom')} side="right">
                <button
                  type="button"
                  className="ta-icon-btn"
                  data-testid="ta-create-room-btn"
                  aria-label={t('sidebar.createRoom')}
                  onClick={onOpenCreateRoom}
                >
                  <IconPlusOutlineRegular size={14} />
                </button>
              </Tooltip>
            </div>
          </div>
          <button
            type="button"
            className="ta-join-lan-btn"
            data-testid="ta-join-lan-room-row-btn"
            onClick={() => {
              onOpenJoinLanRoom();
              onCloseMobile();
            }}
          >
            <IconLinkOutlineRegular size={12} />
            <span>{t('sidebar.joinLanRoom')}</span>
          </button>
          {!snapshot || snapshot.rooms.length === 0 ? (
            <div className="ta-empty-hint">{t('sidebar.noRooms')}</div>
          ) : (
            snapshot.rooms.map((room) => {
              const unread = unreadByRoom[room.roomId] ?? 0;
              const isOwner = room.ownerPeerId === snapshot.self.peerId;
              const active = room.roomId === selectedRoomId;
              const isGuestRoom = !isOwner && Boolean(
                snapshot.roomGuests?.some((g) => g.roomId === room.roomId && g.role === 'host'),
              );
              const hasPending = Boolean(
                snapshot.pendingKnocks?.some((k) => k.roomId === room.roomId) ||
                snapshot.pendingAgentApprovals?.some((a) => a.roomId === room.roomId),
              );
              return (
                <button
                  key={room.roomId}
                  type="button"
                  data-testid={`ta-room-${room.roomId}`}
                  className={`ta-room-row${active ? ' ta-active' : ''}`}
                  onClick={() => {
                    onSelectRoom(room.roomId);
                    onCloseMobile();
                  }}
                >
                  <span className="ta-room-hash" aria-hidden="true">#</span>
                  <span className="ta-room-name">{room.name}</span>
                  {room.closedAt !== null && <Tag tone="neutral">{t('sidebar.closedBadge')}</Tag>}
                  {isGuestRoom && room.closedAt === null && <Tag tone="warning">{t('sidebar.guestBadge')}</Tag>}
                  {hasPending && <span className="ta-room-pending-dot" />}
                  {room.circuitBrokenChainId && (
                    <span className="ta-room-breaker-dot" title={t('room.circuitBroken')} />
                  )}
                  {isOwner && unread === 0 && !hasPending && room.closedAt === null && (
                    <span className="ta-room-owner-mark" title={t('common.owner')}>★</span>
                  )}
                  {unread > 0 && <span className="ta-room-unread">{unread > 99 ? '99+' : unread}</span>}
                </button>
              );
            })
          )}
        </section>

        {/* Peers & Pairing */}
        <section className="ta-section">
          <div className="ta-section-head">
            <span>{t('sidebar.peersAndPairing')}</span>
          </div>

          <div className="ta-pair-actions">
            <button
              type="button"
              className="ta-pair-chip-btn"
              data-testid="ta-quick-pair-code-btn"
              onClick={onQuickGenerateCode}
            >
              <IconLinkOutlineRegular size={12} />
              <span>{t('sidebar.pairCode')}</span>
            </button>
            <button
              type="button"
              className="ta-pair-chip-btn"
              data-testid="ta-open-lan-join-btn"
              onClick={() => onOpenPairing('lan')}
            >
              <IconPlusOutlineRegular size={12} />
              <span>{t('sidebar.joinLan')}</span>
            </button>
            <button
              type="button"
              className="ta-pair-chip-btn"
              data-testid="ta-open-tailnet-btn"
              onClick={() => onOpenPairing('tailnet')}
            >
              <IconGlobeOutlineRegular size={12} />
              <span>{t('sidebar.tailnetAdd')}</span>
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
                  <button
                    type="button"
                    className="ta-icon-btn"
                    aria-label={t('common.copy')}
                    onClick={handleCopyCode}
                  >
                    <IconCopyOutlineRegular size={12} />
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Pending Approvals */}
          {snapshot && snapshot.pendingMatches.length > 0 && (
            <>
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
                  <div className="ta-peer-card-meta">
                    @{p.agentHandle} · {p.tailscaleLogin || p.endpoint}
                  </div>
                  <div className="ta-peer-card-actions">
                    <button
                      type="button"
                      className="ta-mini-btn ta-primary"
                      onClick={() => onApprovePending(p.peerId)}
                    >
                      {t('sidebar.approve')}
                    </button>
                    <button
                      type="button"
                      className="ta-mini-btn ta-danger"
                      onClick={() => onRequestDismatch(p.peerId, p.displayName)}
                    >
                      {t('sidebar.block')}
                    </button>
                  </div>
                </div>
              ))}
            </>
          )}

          {/* Matched Peers */}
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
                    <button
                      type="button"
                      className="ta-mini-btn ta-danger"
                      onClick={() => onRequestDismatch(p.peerId, p.displayName)}
                    >
                      {t('sidebar.dismatch')}
                    </button>
                  </div>
                </div>
              );
            })
          )}

          {/* Discovered Peers */}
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
              const dotState = isTailnet
                ? (d.tailagentReachable ? 'done' : d.online ? 'warning' : 'idle')
                : 'done';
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
                      <button
                        type="button"
                        className="ta-mini-btn ta-primary"
                        onClick={() => onMatchTailnet(endpoint, d.displayName)}
                      >
                        {t('sidebar.match')}
                      </button>
                    ) : isTailnet ? (
                      <span
                        className="ta-peer-status-hint"
                        data-testid={`ta-discovered-status-${d.key}`}
                      >
                        {d.online
                          ? formatTemplate(t('sidebar.tailagentNotRunning'), { port: d.port })
                          : t('common.offline')}
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="ta-mini-btn"
                        onClick={() => onOpenPairing('lan', endpoint)}
                      >
                        {t('sidebar.joinWithCode')}
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}

          {/* Tombstones */}
          {snapshot && snapshot.tombstones.length > 0 && (
            <div style={{ marginTop: 6 }}>
              <button
                type="button"
                className="ta-collapse-btn"
                onClick={() => setTombstonesOpen((v) => !v)}
              >
                {tombstonesOpen ? (
                  <IconChevronDownOutlineRegular size={12} />
                ) : (
                  <IconChevronRightOutlineRegular size={12} />
                )}
                <span>{formatTemplate(t('sidebar.tombstones'), { count: snapshot.tombstones.length })}</span>
              </button>
              {tombstonesOpen && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4, padding: '0 2px' }}>
                  <div className="ta-empty-hint" style={{ padding: '2px 4px' }}>
                    {t('sidebar.tombstoneHint')}
                  </div>
                  {snapshot.tombstones.map((tb) => (
                    <div key={tb.peerId} className="ta-tombstone-row">
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 4 }}>
                        <span style={{ fontFamily: 'var(--ds-font-family-code)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {tb.peerId}
                        </span>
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
      </div>
    </aside>
  );
}
