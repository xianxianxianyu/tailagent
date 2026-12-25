import { useEffect, useRef, useState } from 'react';
import {
  Button,
  Checkbox,
  IconCopyOutlineRegular,
  Input,
  Modal,
  Tag,
  writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives/client';
import type { Room, TailAgentStateSnapshot } from '../../shared/api.ts';
import type { TailAgentLocaleKey } from '../locales.ts';
import { formatTemplate, getMemberDevicePeerIds, listAutoMatchRoomCandidates } from '../utils.ts';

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
  readonly onCreate: (name: string, selections: readonly RoomPeerSelection[], maxHops: number) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [maxHops, setMaxHops] = useState('6');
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
      await onCreate(trimmed, selectedItems, hopsNum);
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
  room,
  snapshot,
  t,
  onClose,
  onRefreshDiscovery,
  onInvite,
}: {
  readonly open: boolean;
  readonly room: Room | null;
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly t: TFn;
  readonly onClose: () => void;
  readonly onRefreshDiscovery: () => Promise<void>;
  readonly onInvite: (roomId: string, selections: readonly RoomPeerSelection[]) => Promise<void>;
}) {
  const existingPeerIds = new Set<string>();
  for (const m of room?.members ?? []) {
    for (const devId of getMemberDevicePeerIds(m)) {
      existingPeerIds.add(devId);
    }
  }
  const candidates = buildRoomPeerCandidates(snapshot, existingPeerIds);
  const [selected, setSelected] = useState<string[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wasOpenRef = useRef(false);
  const lastRoomIdRef = useRef<string | null>(null);
  const seenCandidateIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const roomId = room?.roomId ?? null;
    if (open && (!wasOpenRef.current || lastRoomIdRef.current !== roomId)) {
      const initialIds = candidates.map((c) => c.selection.id);
      seenCandidateIdsRef.current = new Set(initialIds);
      setSelected(initialIds);
      setError(null);
      setRefreshing(true);
      void onRefreshDiscovery()
        .catch(() => {})
        .finally(() => setRefreshing(false));
    }
    wasOpenRef.current = open;
    lastRoomIdRef.current = roomId;
  }, [open, room?.roomId, onRefreshDiscovery]);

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

  return (
    <Modal
      open={open && room !== null}
      onClose={onClose}
      title={t('modal.invite.title')}
      {...(room ? { description: formatTemplate(t('modal.invite.desc'), { room: room.name }) } : {})}
      closeLabel={t('common.close')}
      footer={(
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
      )}
    >
      <div className="ta-modal-body">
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
        {error && <div className="ta-form-error">{error}</div>}
      </div>
    </Modal>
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
