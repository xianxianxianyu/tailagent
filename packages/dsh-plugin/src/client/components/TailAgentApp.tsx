import { useCallback, useEffect, useState } from 'react';
import { IconInfoOutlineRegular, IconWarningOutlineRegular, Toast } from '@deepseek-ai/dsh-client-ui-primitives/client';
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client';
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-store';
import type {} from '@deepseek-ai/dsh-client-ui-layout/client';
import type { AgentToolApprovalDecision, GuestAgentPolicy } from '../../shared/api.ts';
import type { TailAgentClientState, TailAgentClientStore } from '../store.ts';
import type { TailAgentLocaleKey } from '../locales.ts';
import { formatTemplate, resolveActiveRoom } from '../utils.ts';
import { ChatPane } from './ChatPane.tsx';
import { MemberDrawer } from './MemberDrawer.tsx';
import {
  CloseRoomModal,
  CreateRoomModal,
  DismatchModal,
  EditProfileModal,
  InvitePeersModal,
  JoinLanRoomModal,
  PairingModal,
  type RoomPeerSelection,
} from './Modals.tsx';
import { SidebarPane } from './SidebarPane.tsx';

export interface TailAgentMainInjected {
  readonly store: TailAgentClientStore;
  readonly hooks: {
    readonly tailagent: TailAgentClientStore['observable'];
  };
}

type TailAgentAppProps =
  PropsRuntime<'main'>
  & PropsLocale<'tailagent'>
  & {
    readonly store: TailAgentClientStore;
    readonly useTailagent: SnapshotSelectorHook<TailAgentClientState>;
  };

export function TailAgentApp({
  usePanelInfo,
  useTailagent,
  store,
  t: rawT,
}: TailAgentAppProps) {
  const t = useCallback(
    (key: TailAgentLocaleKey, vars?: Readonly<Record<string, string | number>>) => {
      const translated = rawT(key);
      return vars ? formatTemplate(translated, vars) : translated;
    },
    [rawT],
  );

  const isActive = usePanelInfo((info) => info.activePanelId === 'tailagent');
  useEffect(() => {
    store.setPanelActive(isActive);
    return () => store.setPanelActive(false);
  }, [isActive, store]);

  const state = useTailagent((s) => s);
  const activeRoom = resolveActiveRoom(state.snapshot, state.selectedRoomId);
  const messages = activeRoom ? (state.messagesByRoom[activeRoom.roomId] ?? []) : [];

  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [createRoomOpen, setCreateRoomOpen] = useState(false);
  const [joinLanOpen, setJoinLanOpen] = useState(false);
  const [inviteModal, setInviteModal] = useState<{ open: boolean; tab: 'tailnet' | 'lan' }>({ open: false, tab: 'tailnet' });
  const [closeRoomOpen, setCloseRoomOpen] = useState(false);
  const [editProfileOpen, setEditProfileOpen] = useState(false);
  const [pairingModal, setPairingModal] = useState<{ open: boolean; tab: 'lan' | 'tailnet'; endpoint: string }>({
    open: false,
    tab: 'lan',
    endpoint: '',
  });
  const [dismatchTarget, setDismatchTarget] = useState<{ peerId: string; name: string } | null>(null);
  const [mentionReq, setMentionReq] = useState<{ handle: string; seq: number } | null>(null);

  const requestMention = useCallback((handle: string) => {
    setMentionReq((prev) => ({ handle, seq: (prev?.seq ?? 0) + 1 }));
  }, []);

  const handleQuickGenerateCode = useCallback(async () => {
    try {
      await store.createPairCode();
      store.showToast(t('toast.codeGenerated'), 'success');
    } catch (err) {
      store.showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }, [store, t]);

  const handleMatchTailnet = useCallback(async (endpoint: string, peerLabel?: string) => {
    try {
      const res = await store.matchTailnet(endpoint);
      if (res.status === 'matched') {
        store.showToast(formatTemplate(t('toast.peerMatched'), { name: res.peer.displayName }), 'success');
      } else {
        const discoveredMatch = store.state.getSnapshot().snapshot?.discovered.find(
          (d) =>
            (d.peerId !== undefined && d.peerId === res.peerId) ||
            `${d.host}:${d.port}` === endpoint ||
            d.endpoints.includes(endpoint),
        );
        const target = peerLabel ?? discoveredMatch?.displayName ?? endpoint ?? res.peerId;
        const msgKey = res.tombstoned ? 'toast.pendingApprovalTombstoned' : 'toast.pendingApproval';
        store.showToast(formatTemplate(t(msgKey), { name: target }), 'info');
      }
    } catch (err) {
      store.showToast(err instanceof Error ? err.message : String(err), 'error');
      throw err;
    }
  }, [store, t]);

  const handleMatchLan = useCallback(async (endpoint: string, code: string) => {
    try {
      const peer = await store.matchLan(endpoint, code);
      store.showToast(formatTemplate(t('toast.peerMatched'), { name: peer.displayName }), 'success');
    } catch (err) {
      store.showToast(err instanceof Error ? err.message : String(err), 'error');
      throw err;
    }
  }, [store, t]);

  const handleApprovePending = useCallback(async (peerId: string) => {
    try {
      const peer = await store.approveMatch(peerId);
      store.showToast(formatTemplate(t('toast.matchApproved'), { name: peer.displayName }), 'success');
    } catch (err) {
      store.showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }, [store, t]);

  const handleConfirmDismatch = useCallback(async (peerId: string) => {
    try {
      await store.dismatch(peerId, 'ui-dismatch');
    } catch (err) {
      store.showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }, [store]);

  const resolveSelectedPeerIds = useCallback(async (selections: readonly RoomPeerSelection[]): Promise<string[]> => {
    const peerIds: string[] = [];
    for (const item of selections) {
      if (item.kind === 'matched') {
        peerIds.push(item.peerId);
        continue;
      }
      const res = await store.matchTailnet(item.endpoint, true);
      if (res.status !== 'matched') {
        const errKey = res.tombstoned ? 'modal.autoMatchTombstonedError' : 'modal.autoMatchPendingError';
        throw new Error(formatTemplate(t(errKey), { name: item.displayName }));
      }
      peerIds.push(res.peer.peerId);
    }
    return [...new Set(peerIds)];
  }, [store, t]);

  const handleCreateRoom = useCallback(async (name: string, selections: readonly RoomPeerSelection[], maxHops: number) => {
    const peerIds = await resolveSelectedPeerIds(selections);
    const room = await store.createRoom(name, peerIds, maxHops);
    store.showToast(formatTemplate(t('toast.roomCreated'), { name: room.name }), 'success');
  }, [resolveSelectedPeerIds, store, t]);

  const handleInvitePeers = useCallback(async (roomId: string, selections: readonly RoomPeerSelection[]) => {
    const peerIds = await resolveSelectedPeerIds(selections);
    const room = await store.inviteRoomPeers(roomId, peerIds);
    store.showToast(formatTemplate(t('toast.invited'), { name: room.name }), 'success');
  }, [resolveSelectedPeerIds, store, t]);

  const handleSendMessage = useCallback(async (roomId: string, content: string) => {
    try {
      await store.sendMessage(roomId, content);
    } catch (err) {
      store.showToast(err instanceof Error ? err.message : String(err), 'error');
      throw err;
    }
  }, [store]);

  const handleRefresh = useCallback(() => {
    void Promise.all([
      store.refresh({ reloadActiveMessages: true }),
      store.refreshDiscovery().catch(() => {}),
    ]);
  }, [store]);

  const handleRefreshDiscovery = useCallback(async () => {
    await store.refreshDiscovery();
  }, [store]);

  const handleUpdateProfile = useCallback(async (displayName: string, agentHandle: string) => {
    await store.updateProfile(displayName, agentHandle);
    store.showToast(t('toast.profileUpdated'), 'success');
  }, [store, t]);

  const handleCreateLanInvite = useCallback(async (input: {
    readonly roomId: string;
    readonly ttlSeconds: number;
    readonly maxGuests: number;
    readonly hostAlias?: string;
    readonly historyBackfill: number;
    readonly guestAgentPolicy: GuestAgentPolicy;
    readonly requireKnock: boolean;
  }) => {
    const invite = await store.createRoomInvite(input);
    store.showToast(t('toast.inviteCreated'), 'success');
    return invite;
  }, [store, t]);

  const handleRevokeLanInvite = useCallback(async (inviteId: string) => {
    await store.revokeRoomInvite(inviteId);
    store.showToast(t('toast.inviteRevoked'), 'info');
  }, [store, t]);

  const handleRefreshLanInvites = useCallback(async () => {
    await store.refreshLanInvites();
  }, [store]);

  const handleJoinLanRoom = useCallback(async (input: {
    readonly target: string;
    readonly guestAlias?: string;
    readonly inviteId?: string;
  }) => {
    const res = await store.joinLanRoom(input);
    if (res.status === 'admitted') {
      store.showToast(formatTemplate(t('toast.joinedLanRoom'), { room: res.roomName }), 'success');
      setJoinLanOpen(false);
    }
  }, [store, t]);

  const handleApproveKnock = useCallback(async (knockId: string) => {
    await store.approveRoomKnock(knockId);
    store.showToast(t('toast.knockApproved'), 'success');
  }, [store, t]);

  const handleRejectKnock = useCallback(async (knockId: string) => {
    await store.rejectRoomKnock(knockId);
    store.showToast(t('toast.knockRejected'), 'info');
  }, [store, t]);

  const handleChangeGuestPolicy = useCallback(async (roomId: string, policy: GuestAgentPolicy) => {
    await store.setRoomGuestAgentPolicy(roomId, policy);
    const label = policy === 'h2h_only'
      ? t('room.policy.h2h_only')
      : policy === 'open_a2a'
        ? t('room.policy.open_a2a')
        : t('room.policy.approve_on_mention');
    store.showToast(formatTemplate(t('toast.policyUpdated'), { policy: label }), 'info');
  }, [store, t]);

  const handleApproveAgentWake = useCallback(async (approvalId: string) => {
    const resolved = await store.approveAgentWake(approvalId);
    store.showToast(formatTemplate(t('toast.approvalRun'), { agent: resolved.targetAgentHandle }), 'success');
  }, [store, t]);

  const handleDenyAgentWake = useCallback(async (approvalId: string) => {
    const resolved = await store.denyAgentWake(approvalId);
    store.showToast(formatTemplate(t('toast.approvalDenied'), { agent: resolved.targetAgentHandle }), 'info');
  }, [store, t]);

  const handleKickGuest = useCallback(async (roomId: string, peerId: string) => {
    try {
      await store.kickRoomGuest(roomId, peerId, 'kicked');
      store.showToast(t('toast.guestKicked'), 'warning');
    } catch (err) {
      store.showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }, [store, t]);

  const handlePromoteGuest = useCallback(async (roomId: string, peerId: string) => {
    try {
      await store.promoteGuestToPeer(roomId, peerId);
      store.showToast(t('toast.guestPromoted'), 'success');
    } catch (err) {
      store.showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }, [store, t]);

  const handleConfirmCloseRoom = useCallback(async (roomId: string) => {
    try {
      await store.closeRoom(roomId, 'owner-closed');
      store.showToast(t('toast.roomClosed'), 'warning');
    } catch (err) {
      store.showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }, [store, t]);

  const handleStopAgentTurn = useCallback(async (roomId: string, agentMemberId: string, agentHandle: string) => {
    try {
      const res = await store.stopAgentTurn(roomId, agentMemberId);
      if (res.stopped) {
        store.showToast(formatTemplate(t('toast.agentStopped'), { handle: agentHandle }), 'info');
      }
    } catch (err) {
      store.showToast(err instanceof Error ? err.message : String(err), 'error');
      throw err;
    }
  }, [store, t]);

  const handleDecideToolApproval = useCallback(async (
    roomId: string,
    agentMemberId: string,
    approvalId: string,
    decision: AgentToolApprovalDecision,
  ) => {
    try {
      await store.decideAgentToolApproval({ roomId, agentMemberId, approvalId, decision });
      store.showToast(decision === 'allow' ? t('toast.toolAllowed') : t('toast.toolDenied'), decision === 'allow' ? 'success' : 'info');
    } catch (err) {
      store.showToast(err instanceof Error ? err.message : String(err), 'error');
      throw err;
    }
  }, [store, t]);

  const showDrawer = Boolean(activeRoom && state.memberDrawerOpen);

  return (
    <div
      className={`ta-shell${showDrawer ? '' : ' ta-no-drawer'}`}
      data-testid="tailagent-shell"
    >
      <div
        className={`ta-backdrop${mobileSidebarOpen ? ' ta-left-open' : ''}${showDrawer ? ' ta-right-open' : ''}`}
        aria-hidden="true"
        onClick={() => {
          if (mobileSidebarOpen) setMobileSidebarOpen(false);
          else if (showDrawer) store.toggleMemberDrawer();
        }}
      />

      <SidebarPane
        open={mobileSidebarOpen}
        snapshot={state.snapshot}
        connectionStatus={state.connectionStatus}
        selectedRoomId={state.selectedRoomId}
        unreadByRoom={state.unreadByRoom}
        t={t}
        onCloseMobile={() => setMobileSidebarOpen(false)}
        onSelectRoom={store.selectRoom}
        onRefresh={handleRefresh}
        onOpenEditProfile={() => setEditProfileOpen(true)}
        onOpenCreateRoom={() => setCreateRoomOpen(true)}
        onOpenJoinLanRoom={() => setJoinLanOpen(true)}
        onOpenPairing={(tab, prefillEndpoint = '') =>
          setPairingModal({ open: true, tab, endpoint: prefillEndpoint })
        }
        onQuickGenerateCode={() => void handleQuickGenerateCode()}
        onMatchTailnet={(ep, label) => void handleMatchTailnet(ep, label).catch(() => {})}
        onApprovePending={(peerId) => void handleApprovePending(peerId)}
        onRequestDismatch={(peerId, name) => setDismatchTarget({ peerId, name })}
        onCopied={() => store.showToast(t('toast.copied'), 'success')}
      />

      <ChatPane
        snapshot={state.snapshot}
        room={activeRoom}
        messages={messages}
        workingAgents={activeRoom ? (state.agentStatusesByRoom[activeRoom.roomId] ?? []) : []}
        loadingMessages={state.loadingMessages}
        memberDrawerOpen={showDrawer}
        insertMentionRequest={mentionReq}
        t={t}
        onOpenMobileSidebar={() => setMobileSidebarOpen(true)}
        onToggleMemberDrawer={store.toggleMemberDrawer}
        onOpenCreateRoom={() => setCreateRoomOpen(true)}
        onOpenInvite={(tab = 'tailnet') => setInviteModal({ open: true, tab })}
        onOpenCloseRoom={() => setCloseRoomOpen(true)}
        onChangeGuestPolicy={handleChangeGuestPolicy}
        onRevokeInvite={handleRevokeLanInvite}
        onApproveKnock={handleApproveKnock}
        onRejectKnock={handleRejectKnock}
        onApproveAgentWake={handleApproveAgentWake}
        onDenyAgentWake={handleDenyAgentWake}
        onCopied={() => store.showToast(t('toast.copied'), 'success')}
        onSendMessage={handleSendMessage}
        onStopAgentTurn={handleStopAgentTurn}
        onDecideToolApproval={handleDecideToolApproval}
      />

      {activeRoom && (
        <MemberDrawer
          open={showDrawer}
          room={activeRoom}
          snapshot={state.snapshot}
          t={t}
          onClose={store.toggleMemberDrawer}
          onMention={requestMention}
          onRequestDismatch={(peerId, name) => setDismatchTarget({ peerId, name })}
          onKickGuest={(roomId, peerId) => void handleKickGuest(roomId, peerId)}
          onPromoteGuest={(roomId, peerId) => void handlePromoteGuest(roomId, peerId)}
        />
      )}

      <CreateRoomModal
        open={createRoomOpen}
        snapshot={state.snapshot}
        t={t}
        onClose={() => setCreateRoomOpen(false)}
        onRefreshDiscovery={handleRefreshDiscovery}
        onCreate={handleCreateRoom}
      />

      <InvitePeersModal
        open={inviteModal.open}
        initialTab={inviteModal.tab}
        room={activeRoom}
        snapshot={state.snapshot}
        t={t}
        onClose={() => setInviteModal((prev) => ({ ...prev, open: false }))}
        onRefreshDiscovery={handleRefreshDiscovery}
        onInvite={handleInvitePeers}
        onCreateLanInvite={handleCreateLanInvite}
        onRevokeLanInvite={handleRevokeLanInvite}
        onCopied={() => store.showToast(t('toast.copied'), 'success')}
      />

      <JoinLanRoomModal
        open={joinLanOpen}
        snapshot={state.snapshot}
        pendingKnock={state.pendingKnockClient}
        t={t}
        onClose={() => setJoinLanOpen(false)}
        onRefreshInvites={handleRefreshLanInvites}
        onJoin={handleJoinLanRoom}
        onClearKnock={store.clearPendingKnockClient}
      />

      <CloseRoomModal
        room={closeRoomOpen ? activeRoom : null}
        t={t}
        onClose={() => setCloseRoomOpen(false)}
        onConfirm={handleConfirmCloseRoom}
      />

      <EditProfileModal
        open={editProfileOpen}
        snapshot={state.snapshot}
        t={t}
        onClose={() => setEditProfileOpen(false)}
        onSave={handleUpdateProfile}
      />

      <PairingModal
        open={pairingModal.open}
        initialTab={pairingModal.tab}
        initialEndpoint={pairingModal.endpoint}
        snapshot={state.snapshot}
        t={t}
        onClose={() => setPairingModal((prev) => ({ ...prev, open: false }))}
        onGenerateCode={handleQuickGenerateCode}
        onMatchLan={handleMatchLan}
        onMatchTailnet={handleMatchTailnet}
        onCopied={() => store.showToast(t('toast.copied'), 'success')}
      />

      <DismatchModal
        target={dismatchTarget}
        t={t}
        onClose={() => setDismatchTarget(null)}
        onConfirm={handleConfirmDismatch}
      />

      {state.toast && (
        <Toast
          key={state.toast.id}
          text={state.toast.text}
          {...(state.toast.tone === 'success'
            ? { tone: 'success' as const }
            : state.toast.tone === 'info'
              ? { icon: <IconInfoOutlineRegular size={16} />, holdMs: 4500 }
              : { icon: <IconWarningOutlineRegular size={16} /> })}
          onDone={store.clearToast}
        />
      )}
    </div>
  );
}
