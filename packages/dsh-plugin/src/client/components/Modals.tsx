import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  Checkbox,
  IconCopyOutlineRegular,
  IconRefreshOutlineRegular,
  Input,
  Modal,
  Tag,
  writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives/client';
import type { GuestAgentPolicy, Room, RoomInviteRecord, TailAgentStateSnapshot } from '../../shared/api.ts';
import type { TailAgentLocaleKey } from '../locales.ts';
import { encodeQrMatrix, qrToSvgPath } from '../qr.ts';
import type { PendingKnockClientState } from '../store.ts';
import {
  formatDurationMMSS,
  formatSixDigitSpaced,
  formatTemplate,
  getMemberDevicePeerIds,
  listAutoMatchRoomCandidates,
} from '../utils.ts';

function QrCodeSvg({ value, size = 132 }: { readonly value: string; readonly size?: number }) {
  const rendered = useMemo(() => {
    const matrix = encodeQrMatrix(value);
    if (!matrix) return null;
    return qrToSvgPath(matrix, 4);
  }, [value]);
  if (!rendered) return null;
  return (
    <svg
      className="ta-qr-svg"
      data-testid="ta-invite-qr-svg"
      width={size}
      height={size}
      viewBox={rendered.viewBox}
      shapeRendering="crispEdges"
      role="img"
      aria-label={value}
    >
      <rect width="100%" height="100%" fill="#ffffff" />
      <path d={rendered.d} fill="#111111" />
    </svg>
  );
}

type TFn = (key: TailAgentLocaleKey, vars?: Readonly<Record<string, string | number>>) => string;

export type RoomPeerSelection =
  | { readonly kind: 'matched'; readonly id: string; readonly peerId: string }
  | {
      readonly kind: 'discovered-tailnet';
      readonly id: string;
      readonly key: string;
      readonly endpoint: string;
      readonly displayName: string;
      readonly peerId?: string;
    };

interface RoomPeerCandidate {
  readonly selection: RoomPeerSelection;
  readonly label: string;
}

function buildRoomPeerCandidates(
  snapshot: TailAgentStateSnapshot | null,
  excludePeerIds?: ReadonlySet<string>,
): RoomPeerCandidate[] {
  if (!snapshot) return [];
  const matched: RoomPeerCandidate[] = snapshot.peers
    .filter((p) => !excludePeerIds?.has(p.peerId))
    .map((p) => ({
      selection: { kind: 'matched', id: p.peerId, peerId: p.peerId },
      label: `${p.displayName} (@${p.agentHandle})`,
    }));

  const discovered: RoomPeerCandidate[] = listAutoMatchRoomCandidates(snapshot, excludePeerIds).map((d) => {
    const endpoint = d.endpoints[0] ?? `${d.host}:${d.port}`;
    const id = d.peerId ?? d.key;
    const handleSuffix = d.agentHandle ? ` (@${d.agentHandle})` : '';
    return {
      selection: {
        kind: 'discovered-tailnet',
        id,
        key: d.key,
        endpoint,
        displayName: d.displayName,
        ...(d.peerId ? { peerId: d.peerId } : {}),
      },
      label: `${d.displayName}${handleSuffix}`,
    };
  });

  return [...matched, ...discovered];
}

export function CreateRoomModal({
  open,
  snapshot,
  t,
  onClose,
  onRefreshDiscovery,
  onCreate,
}: {
  readonly open: boolean;
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly t: TFn;
  readonly onClose: () => void;
  readonly onRefreshDiscovery: () => Promise<void>;
  readonly onCreate: (
    name: string,
    selections: readonly RoomPeerSelection[],
    maxHops: number,
    workspacePath?: string,
  ) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [maxHops, setMaxHops] = useState('6');
  const [workspacePath, setWorkspacePath] = useState('');
  const [selectedPeers, setSelectedPeers] = useState<string[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wasOpenRef = useRef(false);
  const seenCandidateIdsRef = useRef<Set<string>>(new Set());

  const candidates = buildRoomPeerCandidates(snapshot);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setName('');
      setMaxHops('6');
      setWorkspacePath('');
      const initialIds = candidates.map((c) => c.selection.id);
      seenCandidateIdsRef.current = new Set(initialIds);
      setSelectedPeers(initialIds);
      setError(null);
      setRefreshing(true);
      void onRefreshDiscovery()
        .catch(() => {})
        .finally(() => setRefreshing(false));
    }
    wasOpenRef.current = open;
  }, [open, onRefreshDiscovery]);

  useEffect(() => {
    if (!open) return;
    const newlyArrived: string[] = [];
    for (const c of candidates) {
      if (!seenCandidateIdsRef.current.has(c.selection.id)) {
        seenCandidateIdsRef.current.add(c.selection.id);
        newlyArrived.push(c.selection.id);
      }
    }
    if (newlyArrived.length > 0) {
      setSelectedPeers((prev) => [...new Set([...prev, ...newlyArrived])]);
    }
  }, [open, candidates.map((c) => c.selection.id).join('|')]);

  const togglePeer = (id: string, checked: boolean) => {
    setSelectedPeers((prev) => (checked ? [...new Set([...prev, id])] : prev.filter((item) => item !== id)));
  };

  const selectedItems = candidates
    .filter((c) => selectedPeers.includes(c.selection.id))
    .map((c) => c.selection);
  const hasAutoMatchSelected = selectedItems.some((item) => item.kind === 'discovered-tailnet');

  const handleSubmit = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError('Room name is required.');
      return;
    }
    const hopsNum = Math.max(1, Math.min(32, Math.floor(Number(maxHops) || 6)));
    setSubmitting(true);
    setError(null);
    try {
      await onCreate(trimmed, selectedItems, hopsNum, workspacePath.trim() || undefined);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('modal.createRoom.title')}
      description={t('modal.createRoom.desc')}
      closeLabel={t('common.close')}
      footer={(
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>{t('common.cancel')}</Button>
          <Button
            variant="primary"
            size="sm"
            data-testid="ta-modal-create-room-submit"
            disabled={submitting || !name.trim()}
            onClick={() => void handleSubmit()}
          >
            {submitting && hasAutoMatchSelected ? t('modal.matchingAndSubmitting') : t('modal.createRoom.submit')}
          </Button>
        </>
      )}
    >
      <div className="ta-modal-body">
        <div className="ta-field">
          <label className="ta-field-label" htmlFor="ta-room-name-input">{t('modal.createRoom.nameLabel')}</label>
          <Input
            id="ta-room-name-input"
            data-modal-autofocus
            data-testid="ta-modal-room-name-input"
            value={name}
            placeholder={t('modal.createRoom.namePlaceholder')}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && name.trim()) void handleSubmit();
            }}
          />
        </div>
        <div className="ta-field">
          <label className="ta-field-label" htmlFor="ta-room-hops-input">{t('modal.createRoom.maxHopsLabel')}</label>
          <Input
            id="ta-room-hops-input"
            type="number"
            min={1}
            max={32}
            value={maxHops}
            onChange={(e) => setMaxHops(e.target.value)}
          />
        </div>
        <div className="ta-field">
          <label className="ta-field-label" htmlFor="ta-room-ws-input">{t('modal.createRoom.workspaceLabel')}</label>
          <Input
            id="ta-room-ws-input"
            data-testid="ta-modal-room-ws-input"
            value={workspacePath}
            placeholder={t('modal.createRoom.workspacePlaceholder')}
            onChange={(e) => setWorkspacePath(e.target.value)}
          />
        </div>
        <div className="ta-field">
          <span className="ta-field-label">{t('modal.createRoom.peersLabel')}</span>
          {refreshing && <div className="ta-empty-hint">{t('modal.refreshingPeers')}</div>}
          {candidates.length === 0 ? (
            <div className="ta-empty-hint">{t('modal.createRoom.noPeers')}</div>
          ) : (
            <div className="ta-peer-check-list">
              {candidates.map((item) => (
                <div
                  key={item.selection.id}
                  className="ta-peer-check-row"
                  data-testid={`ta-modal-peer-${item.selection.id}`}
                >
                  <Checkbox
                    checked={selectedPeers.includes(item.selection.id)}
                    onChange={(checked) => togglePeer(item.selection.id, checked)}
                    label={item.label}
                  />
                  {item.selection.kind === 'discovered-tailnet' && (
                    <Tag tone="info">{t('modal.sameAccountAutoMatch')}</Tag>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
        {error && <div className="ta-form-error">{error}</div>}
      </div>
    </Modal>
  );
}

export function InvitePeersModal({
  open,
  initialTab = 'tailnet',
  room,
  snapshot,
  t,
  onClose,
  onRefreshDiscovery,
  onInvite,
  onCreateLanInvite,
  onRevokeLanInvite,
  onCopied,
}: {
  readonly open: boolean;
  readonly initialTab?: 'tailnet' | 'lan';
  readonly room: Room | null;
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly t: TFn;
  readonly onClose: () => void;
  readonly onRefreshDiscovery: () => Promise<void>;
  readonly onInvite: (roomId: string, selections: readonly RoomPeerSelection[]) => Promise<void>;
  readonly onCreateLanInvite: (input: {
    readonly roomId: string;
    readonly ttlSeconds: number;
    readonly maxGuests: number;
    readonly hostAlias?: string;
    readonly historyBackfill: number;
    readonly guestAgentPolicy: GuestAgentPolicy;
    readonly requireKnock: boolean;
  }) => Promise<RoomInviteRecord>;
  readonly onRevokeLanInvite: (inviteId: string) => Promise<void>;
  readonly onCopied: () => void;
}) {
  const existingPeerIds = new Set<string>();
  for (const m of room?.members ?? []) {
    for (const devId of getMemberDevicePeerIds(m)) {
      existingPeerIds.add(devId);
    }
  }
  const candidates = buildRoomPeerCandidates(snapshot, existingPeerIds);
  const [tab, setTab] = useState<'tailnet' | 'lan'>(initialTab);
  const [selected, setSelected] = useState<string[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ttlSeconds, setTtlSeconds] = useState(300);
  const [maxGuests, setMaxGuests] = useState(1);
  const [hostAlias, setHostAlias] = useState('');
  const [historyBackfill, setHistoryBackfill] = useState(0);
  const [guestAgentPolicy, setGuestAgentPolicy] = useState<GuestAgentPolicy>('approve_on_mention');
  const [requireKnock, setRequireKnock] = useState(true);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const wasOpenRef = useRef(false);
  const lastRoomIdRef = useRef<string | null>(null);
  const seenCandidateIdsRef = useRef<Set<string>>(new Set());

  const activeInvite = room && snapshot?.roomInvites
    ? snapshot.roomInvites.find((inv) => inv.roomId === room.roomId) ?? null
    : null;

  useEffect(() => {
    const roomId = room?.roomId ?? null;
    if (open && (!wasOpenRef.current || lastRoomIdRef.current !== roomId)) {
      setTab(initialTab);
      const initialIds = candidates.map((c) => c.selection.id);
      seenCandidateIdsRef.current = new Set(initialIds);
      setSelected(initialIds);
      setError(null);
      setTtlSeconds(300);
      setMaxGuests(1);
      setHostAlias('');
      setHistoryBackfill(0);
      setGuestAgentPolicy(room?.guestAgentPolicy ?? 'approve_on_mention');
      setRequireKnock(true);
      setRefreshing(true);
      void onRefreshDiscovery()
        .catch(() => {})
        .finally(() => setRefreshing(false));
    }
    wasOpenRef.current = open;
    lastRoomIdRef.current = roomId;
  }, [open, room?.roomId, initialTab, onRefreshDiscovery]);

  useEffect(() => {
    if (!open || !activeInvite) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(timer);
  }, [open, activeInvite?.inviteId, activeInvite?.expiresAt]);

  useEffect(() => {
    if (!open) return;
    const newlyArrived: string[] = [];
    for (const c of candidates) {
      if (!seenCandidateIdsRef.current.has(c.selection.id)) {
        seenCandidateIdsRef.current.add(c.selection.id);
        newlyArrived.push(c.selection.id);
      }
    }
    if (newlyArrived.length > 0) {
      setSelected((prev) => [...new Set([...prev, ...newlyArrived])]);
    }
  }, [open, candidates.map((c) => c.selection.id).join('|')]);

  const selectedItems = candidates
    .filter((c) => selected.includes(c.selection.id))
    .map((c) => c.selection);
  const hasAutoMatchSelected = selectedItems.some((item) => item.kind === 'discovered-tailnet');

  const secsLeft = activeInvite ? Math.max(0, Math.ceil((activeInvite.expiresAt - nowMs) / 1000)) : 0;
  const totalMs = activeInvite ? Math.max(1000, activeInvite.expiresAt - activeInvite.createdAt) : 300_000;
  const progressPct = activeInvite ? Math.max(0, Math.min(100, ((activeInvite.expiresAt - nowMs) / totalMs) * 100)) : 0;

  const handleSubmit = async () => {
    if (!room || selectedItems.length === 0) return;
    setSubmitting(true);
    setError(null);
    try {
      await onInvite(room.roomId, selectedItems);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCreateLan = async () => {
    if (!room) return;
    setSubmitting(true);
    setError(null);
    try {
      await onCreateLanInvite({
        roomId: room.roomId,
        ttlSeconds,
        maxGuests: Math.max(1, Math.min(10, Math.floor(maxGuests) || 1)),
        ...(hostAlias.trim() ? { hostAlias: hostAlias.trim() } : {}),
        historyBackfill,
        guestAgentPolicy,
        requireKnock,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRevokeLan = async () => {
    if (!activeInvite) return;
    setSubmitting(true);
    setError(null);
    try {
      await onRevokeLanInvite(activeInvite.inviteId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open && room !== null}
      onClose={onClose}
      title={room ? formatTemplate(t('modal.invite.title'), { room: room.name }) : ''}
      description={t('modal.invite.desc')}
      closeLabel={t('common.close')}
      footer={tab === 'tailnet' ? (
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>{t('common.cancel')}</Button>
          <Button
            variant="primary"
            size="sm"
            disabled={submitting || selectedItems.length === 0}
            onClick={() => void handleSubmit()}
          >
            {submitting && hasAutoMatchSelected ? t('modal.matchingAndSubmitting') : t('modal.invite.submit')}
          </Button>
        </>
      ) : (
        <Button variant="ghost" size="sm" onClick={onClose}>{t('common.close')}</Button>
      )}
    >
      <div className="ta-modal-body">
        <div className="ta-tab-bar" role="tablist">
          <button
            type="button"
            role="tab"
            data-testid="ta-invite-tab-tailnet"
            aria-selected={tab === 'tailnet'}
            className={`ta-tab-btn${tab === 'tailnet' ? ' ta-active' : ''}`}
            onClick={() => { setTab('tailnet'); setError(null); }}
          >
            {t('modal.invite.tabTailnet')}
          </button>
          <button
            type="button"
            role="tab"
            data-testid="ta-invite-tab-lan"
            aria-selected={tab === 'lan'}
            className={`ta-tab-btn${tab === 'lan' ? ' ta-active' : ''}`}
            onClick={() => { setTab('lan'); setError(null); }}
          >
            {t('modal.invite.tabLan')}
          </button>
        </div>

        {tab === 'tailnet' ? (
          <>
            {refreshing && <div className="ta-empty-hint">{t('modal.refreshingPeers')}</div>}
            {candidates.length === 0 ? (
              <div className="ta-empty-hint">{t('modal.invite.none')}</div>
            ) : (
              <div className="ta-peer-check-list">
                {candidates.map((item) => (
                  <div
                    key={item.selection.id}
                    className="ta-peer-check-row"
                    data-testid={`ta-modal-peer-${item.selection.id}`}
                  >
                    <Checkbox
                      checked={selected.includes(item.selection.id)}
                      onChange={(checked) =>
                        setSelected((prev) =>
                          checked
                            ? [...new Set([...prev, item.selection.id])]
                            : prev.filter((id) => id !== item.selection.id),
                        )
                      }
                      label={item.label}
                    />
                    {item.selection.kind === 'discovered-tailnet' && (
                      <Tag tone="info">{t('modal.sameAccountAutoMatch')}</Tag>
                    )}
                  </div>
                ))}
              </div>
            )}
          </>
        ) : activeInvite && secsLeft > 0 ? (
          <div className="ta-invite-active-panel" data-testid="ta-invite-lan-active">
            <div className="ta-modal-code-box">
              <div className="ta-field-label">{t('modal.inviteLan.codeLabel')}</div>
              <div className="ta-modal-code-digits" data-testid="ta-invite-lan-code">
                {formatSixDigitSpaced(activeInvite.code)}
              </div>
              <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
                <Tag tone="info">{formatDurationMMSS(secsLeft)}</Tag>
                <Tag tone="neutral">
                  {formatTemplate(t('modal.inviteLan.guestsJoined'), { used: activeInvite.usedCount, max: activeInvite.maxGuests })}
                </Tag>
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<IconCopyOutlineRegular size={12} />}
                  onClick={() => {
                    void writeClipboard(activeInvite.code).then((ok) => {
                      if (ok) onCopied();
                    });
                  }}
                >
                  {t('common.copy')}
                </Button>
              </div>
              <div className="ta-code-progress-track">
                <div className="ta-code-progress-fill" style={{ width: `${progressPct}%` }} />
              </div>
            </div>

            <div className="ta-invite-link-row">
              <div className="ta-field" style={{ flex: '1 1 auto', minWidth: 0 }}>
                <span className="ta-field-label">{t('modal.inviteLan.linkLabel')}</span>
                <div className="ta-share-link-chip" data-testid="ta-invite-lan-link">
                  <code>{activeInvite.shareLink}</code>
                  <button
                    type="button"
                    className="ta-icon-btn"
                    aria-label={t('common.copy')}
                    onClick={() => {
                      void writeClipboard(activeInvite.shareLink).then((ok) => {
                        if (ok) onCopied();
                      });
                    }}
                  >
                    <IconCopyOutlineRegular size={13} />
                  </button>
                </div>
              </div>
              <div className="ta-qr-wrap">
                <QrCodeSvg value={activeInvite.shareLink} size={112} />
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <Button
                variant="outline"
                size="sm"
                data-testid="ta-invite-lan-revoke-btn"
                disabled={submitting}
                onClick={() => void handleRevokeLan()}
              >
                {t('modal.inviteLan.revokeBtn')}
              </Button>
            </div>
          </div>
        ) : (
          <div className="ta-invite-config-grid">
            <div className="ta-field">
              <span className="ta-field-label">{t('modal.inviteLan.ttlLabel')}</span>
              <div className="ta-seg-row">
                <button
                  type="button"
                  className={`ta-seg-btn${ttlSeconds === 300 ? ' ta-active' : ''}`}
                  onClick={() => setTtlSeconds(300)}
                >
                  {t('modal.inviteLan.ttl5m')}
                </button>
                <button
                  type="button"
                  className={`ta-seg-btn${ttlSeconds === 900 ? ' ta-active' : ''}`}
                  onClick={() => setTtlSeconds(900)}
                >
                  {t('modal.inviteLan.ttl15m')}
                </button>
              </div>
            </div>

            <div className="ta-form-two-col">
              <div className="ta-field">
                <label className="ta-field-label" htmlFor="ta-invite-max-guests">{t('modal.inviteLan.maxGuestsLabel')}</label>
                <Input
                  id="ta-invite-max-guests"
                  type="number"
                  min={1}
                  max={10}
                  value={String(maxGuests)}
                  onChange={(e) => setMaxGuests(Math.max(1, Math.min(10, Number(e.target.value) || 1)))}
                />
              </div>
              <div className="ta-field">
                <label className="ta-field-label" htmlFor="ta-invite-host-alias">{t('modal.inviteLan.hostAliasLabel')}</label>
                <Input
                  id="ta-invite-host-alias"
                  maxLength={48}
                  value={hostAlias}
                  placeholder={t('modal.inviteLan.hostAliasPlaceholder')}
                  onChange={(e) => setHostAlias(e.target.value)}
                />
              </div>
            </div>

            <div className="ta-field">
              <span className="ta-field-label">{t('modal.inviteLan.backfillLabel')}</span>
              <div className="ta-seg-row">
                <button
                  type="button"
                  className={`ta-seg-btn${historyBackfill === 0 ? ' ta-active' : ''}`}
                  onClick={() => setHistoryBackfill(0)}
                >
                  {t('modal.inviteLan.backfillNone')}
                </button>
                <button
                  type="button"
                  className={`ta-seg-btn${historyBackfill === 20 ? ' ta-active' : ''}`}
                  onClick={() => setHistoryBackfill(20)}
                >
                  {t('modal.inviteLan.backfill20')}
                </button>
              </div>
            </div>

            <div className="ta-field">
              <span className="ta-field-label">{t('modal.inviteLan.policyLabel')}</span>
              <div className="ta-seg-row">
                <button
                  type="button"
                  className={`ta-seg-btn${guestAgentPolicy === 'h2h_only' ? ' ta-active' : ''}`}
                  onClick={() => setGuestAgentPolicy('h2h_only')}
                >
                  {t('room.policy.h2h_only')}
                </button>
                <button
                  type="button"
                  className={`ta-seg-btn${guestAgentPolicy === 'approve_on_mention' ? ' ta-active' : ''}`}
                  onClick={() => setGuestAgentPolicy('approve_on_mention')}
                >
                  {t('room.policy.approve_on_mention')}
                </button>
                <button
                  type="button"
                  className={`ta-seg-btn${guestAgentPolicy === 'open_a2a' ? ' ta-active' : ''}`}
                  onClick={() => setGuestAgentPolicy('open_a2a')}
                >
                  {t('room.policy.open_a2a')}
                </button>
              </div>
            </div>

            <Checkbox
              checked={requireKnock}
              onChange={setRequireKnock}
              label={t('modal.inviteLan.knockLabel')}
            />

            <span className="ta-empty-hint" style={{ padding: 0 }}>{t('modal.inviteLan.hint')}</span>
            <Button
              variant="primary"
              size="sm"
              data-testid="ta-invite-lan-create-btn"
              disabled={submitting}
              onClick={() => void handleCreateLan()}
            >
              {t('modal.inviteLan.createBtn')}
            </Button>
          </div>
        )}
        {error && <div className="ta-form-error">{error}</div>}
      </div>
    </Modal>
  );
}

export function JoinLanRoomModal({
  open,
  snapshot,
  pendingKnock,
  t,
  onClose,
  onRefreshInvites,
  onJoin,
  onClearKnock,
}: {
  readonly open: boolean;
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly pendingKnock: PendingKnockClientState | null;
  readonly t: TFn;
  readonly onClose: () => void;
  readonly onRefreshInvites: () => Promise<void>;
  readonly onJoin: (input: { readonly target: string; readonly guestAlias?: string; readonly inviteId?: string }) => Promise<void>;
  readonly onClearKnock: () => void;
}) {
  const [target, setTarget] = useState('');
  const [guestAlias, setGuestAlias] = useState('');
  const [selectedInviteId, setSelectedInviteId] = useState<string | undefined>(undefined);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setTarget('');
      setGuestAlias('');
      setSelectedInviteId(undefined);
      setError(null);
      void onRefreshInvites().catch(() => {});
    }
    wasOpenRef.current = open;
  }, [open, onRefreshInvites]);

  useEffect(() => {
    if (open && pendingKnock?.status === 'approved') {
      onClearKnock();
      onClose();
    }
  }, [open, pendingKnock?.status, onClearKnock, onClose]);

  const discoveredInvites = snapshot?.discoveredLanInvites ?? [];

  const handleSubmit = async () => {
    const trimmed = target.trim();
    if (!trimmed) return;
    setSubmitting(true);
    setError(null);
    try {
      await onJoin({
        target: trimmed,
        ...(guestAlias.trim() ? { guestAlias: guestAlias.trim() } : {}),
        ...(selectedInviteId ? { inviteId: selectedInviteId } : {}),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => {
        if (pendingKnock && pendingKnock.status !== 'pending') onClearKnock();
        onClose();
      }}
      title={t('modal.joinLan.title')}
      description={t('modal.joinLan.desc')}
      closeLabel={t('common.close')}
      footer={pendingKnock?.status === 'pending' ? (
        <Button variant="ghost" size="sm" onClick={() => { onClearKnock(); onClose(); }}>
          {t('common.close')}
        </Button>
      ) : (
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>{t('common.cancel')}</Button>
          <Button
            variant="primary"
            size="sm"
            data-testid="ta-join-lan-submit-btn"
            disabled={submitting || !target.trim()}
            onClick={() => void handleSubmit()}
          >
            {t('modal.joinLan.submit')}
          </Button>
        </>
      )}
    >
      <div className="ta-modal-body">
        {pendingKnock?.status === 'pending' ? (
          <div className="ta-knock-waiting" data-testid="ta-join-lan-waiting">
            <strong>{t('modal.joinLan.waitingTitle')}</strong>
            <span className="ta-empty-hint" style={{ padding: 0 }}>
              {formatTemplate(t('modal.joinLan.waitingDesc'), {
                room: pendingKnock.roomAlias,
                host: pendingKnock.hostAlias,
              })}
            </span>
          </div>
        ) : (
          <>
            {pendingKnock?.status === 'rejected' && (
              <div className="ta-form-error">{pendingKnock.error || t('modal.joinLan.rejected')}</div>
            )}
            {pendingKnock?.status === 'expired' && (
              <div className="ta-form-error">{t('modal.joinLan.expired')}</div>
            )}
            <div className="ta-field">
              <label className="ta-field-label" htmlFor="ta-join-lan-target">{t('modal.joinLan.targetLabel')}</label>
              <Input
                id="ta-join-lan-target"
                data-modal-autofocus
                data-testid="ta-join-lan-target-input"
                value={target}
                placeholder={t('modal.joinLan.targetPlaceholder')}
                onChange={(e) => setTarget(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && target.trim()) void handleSubmit();
                }}
              />
            </div>
            <div className="ta-field">
              <label className="ta-field-label" htmlFor="ta-join-lan-alias">{t('modal.joinLan.aliasLabel')}</label>
              <Input
                id="ta-join-lan-alias"
                data-testid="ta-join-lan-alias-input"
                maxLength={48}
                value={guestAlias}
                placeholder={t('modal.joinLan.aliasPlaceholder')}
                onChange={(e) => setGuestAlias(e.target.value)}
              />
            </div>
            <div className="ta-field">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="ta-field-label">{t('modal.joinLan.discoveredLabel')}</span>
                <button
                  type="button"
                  className="ta-icon-btn"
                  aria-label={t('common.refresh')}
                  onClick={() => void onRefreshInvites().catch(() => {})}
                >
                  <IconRefreshOutlineRegular size={13} />
                </button>
              </div>
              {discoveredInvites.length === 0 ? (
                <div className="ta-empty-hint" style={{ padding: '4px 0' }}>{t('modal.joinLan.noneDiscovered')}</div>
              ) : (
                <div className="ta-peer-check-list">
                  {discoveredInvites.map((inv) => (
                    <button
                      key={inv.inviteId}
                      type="button"
                      className={`ta-discovered-invite-row${selectedInviteId === inv.inviteId ? ' ta-selected' : ''}`}
                      onClick={() => setSelectedInviteId(inv.inviteId)}
                    >
                      <span>#{inv.roomAlias} · {inv.hostAlias}</span>
                      <Tag tone="info">{inv.endpoints[0] ?? `${inv.host}:${inv.port}`}</Tag>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
        {error && <div className="ta-form-error">{error}</div>}
      </div>
    </Modal>
  );
}

export function CloseRoomModal({
  room,
  t,
  onClose,
  onConfirm,
}: {
  readonly room: Room | null;
  readonly t: TFn;
  readonly onClose: () => void;
  readonly onConfirm: (roomId: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);

  const handleConfirm = async () => {
    if (!room) return;
    setBusy(true);
    try {
      await onConfirm(room.roomId);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={room !== null}
      onClose={onClose}
      tone="warning"
      title={room ? formatTemplate(t('modal.closeRoom.title'), { room: room.name }) : ''}
      description={t('modal.closeRoom.desc')}
      closeLabel={t('common.close')}
      footer={(
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>{t('common.cancel')}</Button>
          <Button
            variant="primary"
            size="sm"
            data-testid="ta-confirm-close-room-btn"
            disabled={busy}
            onClick={() => void handleConfirm()}
          >
            {t('modal.closeRoom.confirm')}
          </Button>
        </>
      )}
    />
  );
}

export function PairingModal({
  open,
  initialTab,
  initialEndpoint,
  snapshot,
  t,
  onClose,
  onGenerateCode,
  onMatchLan,
  onMatchTailnet,
  onCopied,
}: {
  readonly open: boolean;
  readonly initialTab: 'lan' | 'tailnet';
  readonly initialEndpoint: string;
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly t: TFn;
  readonly onClose: () => void;
  readonly onGenerateCode: () => Promise<void>;
  readonly onMatchLan: (endpoint: string, code: string) => Promise<void>;
  readonly onMatchTailnet: (endpoint: string) => Promise<void>;
  readonly onCopied: () => void;
}) {
  const [tab, setTab] = useState<'lan' | 'tailnet'>(initialTab);
  const [lanEndpoint, setLanEndpoint] = useState(initialEndpoint);
  const [lanCode, setLanCode] = useState('');
  const [tsEndpoint, setTsEndpoint] = useState(initialEndpoint);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setLanEndpoint(initialEndpoint);
    setTsEndpoint(initialEndpoint);
    setLanCode('');
    setError(null);
  }, [open, initialTab, initialEndpoint]);

  const activeCode = snapshot?.activeCodes.at(-1) ?? null;
  useEffect(() => {
    if (!open || !activeCode) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 250);
    return () => clearInterval(timer);
  }, [open, activeCode?.code, activeCode?.expiresAt]);

  const secsLeft = activeCode ? Math.max(0, Math.round((activeCode.expiresAt - nowMs) / 1000)) : 0;
  const totalMs = activeCode ? Math.max(1000, activeCode.expiresAt - activeCode.createdAt) : 60_000;
  const progressPct = activeCode ? Math.max(0, Math.min(100, ((activeCode.expiresAt - nowMs) / totalMs) * 100)) : 0;

  const handleGenerate = async () => {
    setBusy(true);
    setError(null);
    try {
      await onGenerateCode();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleJoinLan = async () => {
    setBusy(true);
    setError(null);
    try {
      await onMatchLan(lanEndpoint.trim(), lanCode.trim());
      setLanCode('');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleTailnet = async () => {
    setBusy(true);
    setError(null);
    try {
      await onMatchTailnet(tsEndpoint.trim());
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('modal.pairing.title')}
      description={t('modal.pairing.desc')}
      closeLabel={t('common.close')}
    >
      <div className="ta-modal-body">
        <div className="ta-tab-bar" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'lan'}
            className={`ta-tab-btn${tab === 'lan' ? ' ta-active' : ''}`}
            onClick={() => setTab('lan')}
          >
            {t('modal.pairing.tabLan')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'tailnet'}
            className={`ta-tab-btn${tab === 'tailnet' ? ' ta-active' : ''}`}
            onClick={() => setTab('tailnet')}
          >
            {t('modal.pairing.tabTailnet')}
          </button>
        </div>

        {tab === 'lan' ? (
          <>
            <div className="ta-field">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="ta-field-label">{t('modal.pairing.generateTitle')}</span>
                <Button variant="outline" size="sm" disabled={busy} onClick={() => void handleGenerate()}>
                  {activeCode && secsLeft > 0 ? t('modal.pairing.regenerateBtn') : t('modal.pairing.generateBtn')}
                </Button>
              </div>
              {activeCode && secsLeft > 0 && (
                <div className="ta-modal-code-box">
                  <div className="ta-modal-code-digits">{activeCode.code}</div>
                  <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 8, marginTop: 6 }}>
                    <Tag tone="info">{formatTemplate(t('sidebar.codeCountdown'), { secs: secsLeft })}</Tag>
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={<IconCopyOutlineRegular size={13} />}
                      onClick={() => {
                        void writeClipboard(activeCode.code).then((ok) => {
                          if (ok) onCopied();
                        });
                      }}
                    >
                      {t('common.copy')}
                    </Button>
                  </div>
                  <div className="ta-code-progress-track">
                    <div className="ta-code-progress-fill" style={{ width: `${progressPct}%` }} />
                  </div>
                </div>
              )}
              <span className="ta-empty-hint" style={{ padding: 0 }}>{t('modal.pairing.codeHint')}</span>
            </div>

            <div className="ta-divider" />

            <div className="ta-field">
              <span className="ta-field-label">{t('modal.pairing.joinTitle')}</span>
              <Input
                data-modal-autofocus
                placeholder={t('modal.pairing.endpointPlaceholder')}
                value={lanEndpoint}
                onChange={(e) => setLanEndpoint(e.target.value)}
              />
              <div style={{ display: 'flex', gap: 8 }}>
                <Input
                  placeholder={t('modal.pairing.codePlaceholder')}
                  maxLength={6}
                  value={lanCode}
                  onChange={(e) => setLanCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  style={{ flex: 1 }}
                />
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busy || !lanEndpoint.trim() || lanCode.trim().length !== 6}
                  onClick={() => void handleJoinLan()}
                >
                  {t('modal.pairing.joinBtn')}
                </Button>
              </div>
            </div>
          </>
        ) : (
          <div className="ta-field">
            <label className="ta-field-label" htmlFor="ta-ts-endpoint-input">
              {t('modal.pairing.endpointLabel')}
            </label>
            <Input
              id="ta-ts-endpoint-input"
              data-modal-autofocus
              placeholder={t('modal.pairing.tailnetEndpointPlaceholder')}
              value={tsEndpoint}
              onChange={(e) => setTsEndpoint(e.target.value)}
            />
            <span className="ta-empty-hint" style={{ padding: 0 }}>{t('modal.pairing.tailnetHint')}</span>
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 4 }}>
              <Button
                variant="primary"
                size="sm"
                disabled={busy || !tsEndpoint.trim()}
                onClick={() => void handleTailnet()}
              >
                {t('modal.pairing.tailnetBtn')}
              </Button>
            </div>
          </div>
        )}
        {error && <div className="ta-form-error">{error}</div>}
      </div>
    </Modal>
  );
}

export function DismatchModal({
  target,
  t,
  onClose,
  onConfirm,
}: {
  readonly target: { readonly peerId: string; readonly name: string } | null;
  readonly t: TFn;
  readonly onClose: () => void;
  readonly onConfirm: (peerId: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);

  const handleConfirm = async () => {
    if (!target) return;
    setBusy(true);
    try {
      await onConfirm(target.peerId);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={target !== null}
      onClose={onClose}
      tone="warning"
      title={target ? formatTemplate(t('modal.dismatch.title'), { name: target.name }) : ''}
      description={t('modal.dismatch.desc')}
      closeLabel={t('common.close')}
      footer={(
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>{t('common.cancel')}</Button>
          <Button variant="primary" size="sm" disabled={busy} onClick={() => void handleConfirm()}>
            {t('modal.dismatch.confirm')}
          </Button>
        </>
      )}
    />
  );
}

const AGENT_HANDLE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function EditProfileModal({
  open,
  snapshot,
  t,
  onClose,
  onSave,
}: {
  readonly open: boolean;
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly t: TFn;
  readonly onClose: () => void;
  readonly onSave: (displayName: string, agentHandle: string) => Promise<void>;
}) {
  const [displayName, setDisplayName] = useState('');
  const [agentHandle, setAgentHandle] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current && snapshot) {
      setDisplayName(snapshot.self.displayName);
      setAgentHandle(snapshot.self.agentHandle);
      setError(null);
    }
    wasOpenRef.current = open;
  }, [open, snapshot]);

  const normalizedHandle = agentHandle.trim().toLowerCase();
  const handleValid = AGENT_HANDLE_PATTERN.test(normalizedHandle);
  const trimmedName = displayName.trim();
  const nameValid = trimmedName.length >= 1 && trimmedName.length <= 64;

  const handleSubmit = async () => {
    if (!nameValid) {
      setError('Display name must be between 1 and 64 characters.');
      return;
    }
    if (!handleValid) {
      setError(t('modal.profile.invalidHandle'));
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onSave(trimmedName, normalizedHandle);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('modal.profile.title')}
      description={t('modal.profile.desc')}
      closeLabel={t('common.close')}
      footer={(
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>{t('common.cancel')}</Button>
          <Button
            variant="primary"
            size="sm"
            data-testid="ta-profile-save-btn"
            disabled={submitting || !nameValid || !handleValid}
            onClick={() => void handleSubmit()}
          >
            {t('modal.profile.save')}
          </Button>
        </>
      )}
    >
      <div className="ta-modal-body">
        <div className="ta-field">
          <label className="ta-field-label" htmlFor="ta-profile-display-name">
            {t('modal.profile.displayNameLabel')}
          </label>
          <Input
            id="ta-profile-display-name"
            data-modal-autofocus
            data-testid="ta-profile-display-name-input"
            maxLength={64}
            value={displayName}
            placeholder={t('modal.profile.displayNamePlaceholder')}
            onChange={(e) => setDisplayName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && nameValid && handleValid) void handleSubmit();
            }}
          />
        </div>
        <div className="ta-field">
          <label className="ta-field-label" htmlFor="ta-profile-agent-handle">
            {t('modal.profile.agentHandleLabel')}
          </label>
          <Input
            id="ta-profile-agent-handle"
            data-testid="ta-profile-agent-handle-input"
            maxLength={32}
            value={agentHandle}
            placeholder={t('modal.profile.agentHandlePlaceholder')}
            onChange={(e) => setAgentHandle(e.target.value.toLowerCase())}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && nameValid && handleValid) void handleSubmit();
            }}
          />
          <span className="ta-empty-hint" style={{ padding: 0 }}>{t('modal.profile.agentHandleHint')}</span>
          {agentHandle.length > 0 && !handleValid && (
            <div className="ta-form-error">{t('modal.profile.invalidHandle')}</div>
          )}
        </div>
        {error && <div className="ta-form-error">{error}</div>}
      </div>
    </Modal>
  );
}


export function BindWorkspaceModal({
  open,
  room,
  snapshot,
  t,
  onClose,
  onBind,
}: {
  readonly open: boolean;
  readonly room: Room | null;
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly t: TFn;
  readonly onClose: () => void;
  readonly onBind: (input: { readonly roomId: string; readonly workspaceId?: string; readonly path?: string }) => Promise<void>;
}) {
  const [pathInput, setPathInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setPathInput(snapshot?.nodeSettings?.defaultWorkspaceRoot ?? '');
      setError(null);
    }
  }, [open, snapshot?.nodeSettings?.defaultWorkspaceRoot]);

  if (!room) return null;
  const boundIds = new Set((snapshot?.roomWorkspaces?.[room.roomId] ?? []).map((b) => b.workspaceId));
  const unboundLocal = (snapshot?.workspaces ?? []).filter((ws) => !boundIds.has(ws.workspaceId));

  const submitPath = async () => {
    if (!pathInput.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      await onBind({ roomId: room.roomId, path: pathInput.trim() });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const submitExisting = async (workspaceId: string) => {
    setSubmitting(true);
    setError(null);
    try {
      await onBind({ roomId: room.roomId, workspaceId });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={formatTemplate(t('modal.bindWorkspace.title'), { room: room.name })}
      description={t('modal.bindWorkspace.desc')}
      closeLabel={t('common.close')}
      footer={(
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>{t('common.cancel')}</Button>
          <Button
            variant="primary"
            size="sm"
            data-testid="ta-modal-bind-ws-submit"
            disabled={submitting || !pathInput.trim()}
            onClick={() => void submitPath()}
          >
            {t('modal.bindWorkspace.submit')}
          </Button>
        </>
      )}
    >
      <div className="ta-modal-body">
        <div className="ta-field">
          <label className="ta-field-label" htmlFor="ta-bind-ws-path">{t('modal.bindWorkspace.pathLabel')}</label>
          <Input
            id="ta-bind-ws-path"
            data-modal-autofocus
            data-testid="ta-modal-bind-ws-path"
            value={pathInput}
            placeholder={t('modal.bindWorkspace.pathPlaceholder')}
            onChange={(e) => setPathInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && pathInput.trim()) void submitPath();
            }}
          />
        </div>
        {unboundLocal.length > 0 && (
          <div className="ta-field">
            <span className="ta-field-label">{t('room.knownWorkspaces')}</span>
            <div className="ta-ws-list">
              {unboundLocal.map((ws) => (
                <div key={ws.workspaceId} className="ta-peer-card">
                  <div className="ta-peer-card-head">
                    <span className="ta-peer-card-name">
                      <Tag tone={ws.kind === 'main' ? 'info' : 'warning'}>{ws.kind}</Tag>
                      <span className="ta-mono-muted">{ws.branch ?? 'detached'}</span>
                    </span>
                    <button
                      type="button"
                      className="ta-mini-btn ta-primary"
                      disabled={submitting}
                      onClick={() => void submitExisting(ws.workspaceId)}
                    >
                      {t('room.bindSubmit')}
                    </button>
                  </div>
                  <div className="ta-ws-path-ellipsis" title={ws.path}>{ws.path}</div>
                </div>
              ))}
            </div>
          </div>
        )}
        {error && <div className="ta-form-error">{error}</div>}
      </div>
    </Modal>
  );
}
