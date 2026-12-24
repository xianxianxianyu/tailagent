import { useEffect, useState } from 'react';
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
import { formatTemplate } from '../utils.ts';

type TFn = (key: TailAgentLocaleKey, vars?: Readonly<Record<string, string | number>>) => string;

export function CreateRoomModal({
  open,
  snapshot,
  t,
  onClose,
  onCreate,
}: {
  readonly open: boolean;
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly t: TFn;
  readonly onClose: () => void;
  readonly onCreate: (name: string, peerIds: readonly string[], maxHops: number) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [maxHops, setMaxHops] = useState('6');
  const [selectedPeers, setSelectedPeers] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName('');
    setMaxHops('6');
    setSelectedPeers((snapshot?.peers ?? []).map((p) => p.peerId));
    setError(null);
  }, [open, snapshot?.peers]);

  const togglePeer = (peerId: string, checked: boolean) => {
    setSelectedPeers((prev) => (checked ? [...new Set([...prev, peerId])] : prev.filter((id) => id !== peerId)));
  };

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
      await onCreate(trimmed, selectedPeers, hopsNum);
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
            {t('modal.createRoom.submit')}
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
          {!snapshot || snapshot.peers.length === 0 ? (
            <div className="ta-empty-hint">{t('modal.createRoom.noPeers')}</div>
          ) : (
            <div className="ta-peer-check-list">
              {snapshot.peers.map((p) => (
                <Checkbox
                  key={p.peerId}
                  checked={selectedPeers.includes(p.peerId)}
                  onChange={(checked) => togglePeer(p.peerId, checked)}
                  label={`${p.displayName} (@${p.agentHandle})`}
                />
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
  onInvite,
}: {
  readonly open: boolean;
  readonly room: Room | null;
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly t: TFn;
  readonly onClose: () => void;
  readonly onInvite: (roomId: string, peerIds: readonly string[]) => Promise<void>;
}) {
  const existingPeerIds = new Set((room?.members ?? []).map((m) => m.peerId));
  const candidates = (snapshot?.peers ?? []).filter((p) => !existingPeerIds.has(p.peerId));
  const [selected, setSelected] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setSelected(candidates.map((p) => p.peerId));
    setError(null);
  }, [open, room?.roomId]);

  const handleSubmit = async () => {
    if (!room || selected.length === 0) return;
    setSubmitting(true);
    setError(null);
    try {
      await onInvite(room.roomId, selected);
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
            disabled={submitting || selected.length === 0}
            onClick={() => void handleSubmit()}
          >
            {t('modal.invite.submit')}
          </Button>
        </>
      )}
    >
      <div className="ta-modal-body">
        {candidates.length === 0 ? (
          <div className="ta-empty-hint">{t('modal.invite.none')}</div>
        ) : (
          <div className="ta-peer-check-list">
            {candidates.map((p) => (
              <Checkbox
                key={p.peerId}
                checked={selected.includes(p.peerId)}
                onChange={(checked) =>
                  setSelected((prev) =>
                    checked ? [...new Set([...prev, p.peerId])] : prev.filter((id) => id !== p.peerId),
                  )
                }
                label={`${p.displayName} (@${p.agentHandle})`}
              />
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
