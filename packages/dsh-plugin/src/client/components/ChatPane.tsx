import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import {
  Button,
  IconChecklistOutlineRegular,
  IconCopyOutlineRegular,
  IconPanelLeftOutlineRegular,
  IconPlusOutlineRegular,
  IconUsersOutlineRegular,
  IconWarningOutlineRegular,
  Pill,
  Tag,
  Tooltip,
  writeClipboard,
  type MarkdownLabels,
} from '@deepseek-ai/dsh-client-ui-primitives/client';
import {
  type AgentExecutionTrace,
  type AgentStatusEvent,
  type AgentToolApprovalDecision,
  type AgentWakeApprovalRecord,
  type GuestAgentPolicy,
  type PlaybookDetail,
  type PlaybookListResult,
  type Room,
  type RoomInviteRecord,
  type RoomKnockRecord,
  type RoomMember,
  type RoomMessage,
  type TailAgentStateSnapshot,
} from '../../shared/api.ts';
import type { ParsedMermaidGraph, ParsedMermaidNode } from '../../shared/playbook-mermaid.ts';
import {
  applySlashCommandToDraft,
  detectSlashTrigger,
  mergeLivePlaybooksWithCatalog,
  type SlashPlaybookEntry,
} from '../../shared/slash-catalog.ts';
import type { TailAgentLocaleKey } from '../locales.ts';
import {
  avatarBackground,
  avatarInitials,
  formatDurationMMSS,
  formatGutterTime,
  formatShortTime,
  formatSixDigitSpaced,
  formatTemplate,
  memberDisplayName,
  peerBadgeInfo,
  resolveHumanDevicesInfo,
  resolveMessageMember,
  shouldGroupMessage,
} from '../utils.ts';
import { ChainOfThoughtCard } from './ChainOfThoughtCard.tsx';
import { MembersPopover } from './MembersPopover.tsx';
import { MessageBody } from './MessageBody.tsx';
import { SlashCommandPalette, type SlashPaletteHandle } from './SlashCommandPalette.tsx';

interface ChatPaneProps {
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly room: Room | null;
  readonly messages: readonly RoomMessage[];
  readonly workingAgents: readonly AgentStatusEvent[];
  readonly loadingMessages: boolean;
  readonly memberDrawerOpen: boolean;
  readonly sidebarCollapsed: boolean;
  readonly taskCount: number;
  readonly playbooks: PlaybookListResult | null;
  readonly playbookDetailByName: Readonly<Record<string, PlaybookDetail>>;
  readonly playbookUsage: Readonly<Record<string, number>>;
  readonly isGuest: boolean;
  readonly insertMentionRequest: { readonly handle: string; readonly seq: number } | null;
  readonly t: (key: TailAgentLocaleKey, vars?: Readonly<Record<string, string | number>>) => string;
  readonly onLoadPlaybookDetail: (name: string) => Promise<PlaybookDetail>;
  readonly onRecordPlaybookUsage: (name: string) => void;
  readonly onDraftTaskFromSlash: (input: {
    readonly playbook: SlashPlaybookEntry;
    readonly attachedSkills: readonly string[];
    readonly focusedNode: ParsedMermaidNode | null;
    readonly graph: ParsedMermaidGraph | null;
    readonly goalText: string;
  }) => Promise<void>;
  readonly onOpenMobileSidebar: () => void;
  readonly onToggleSidebar: () => void;
  readonly onToggleDrawer: () => void;
  readonly onOpenCreateRoom: () => void;
  readonly onOpenInvite: (tab?: 'tailnet' | 'lan') => void;
  readonly onOpenCloseRoom: () => void;
  readonly onRequestDismatch: (peerId: string, name: string) => void;
  readonly onKickGuest: (roomId: string, peerId: string) => void;
  readonly onPromoteGuest: (roomId: string, peerId: string) => void;
  readonly onChangeGuestPolicy: (roomId: string, policy: GuestAgentPolicy) => Promise<void>;
  readonly onRevokeInvite: (inviteId: string) => Promise<void>;
  readonly onApproveKnock: (knockId: string) => Promise<void>;
  readonly onRejectKnock: (knockId: string) => Promise<void>;
  readonly onApproveAgentWake: (approvalId: string) => Promise<void>;
  readonly onDenyAgentWake: (approvalId: string) => Promise<void>;
  readonly onCopied: () => void;
  readonly onSendMessage: (roomId: string, content: string) => Promise<void>;
  readonly onStopAgentTurn: (roomId: string, agentMemberId: string, agentHandle: string) => Promise<void>;
  readonly onDecideToolApproval: (
    roomId: string,
    agentMemberId: string,
    approvalId: string,
    decision: AgentToolApprovalDecision,
  ) => Promise<void>;
}

const POLICY_CYCLE: readonly GuestAgentPolicy[] = ['h2h_only', 'approve_on_mention', 'open_a2a'];

interface MentionQueryState {
  readonly start: number;
  readonly end: number;
  readonly query: string;
}

function detectMentionQuery(text: string, cursor: number): MentionQueryState | null {
  const before = text.slice(0, cursor);
  const match = /(?:^|[\s([【（,;:!?])@([a-zA-Z0-9_-]*)$/.exec(before);
  if (!match) return null;
  const query = match[1] ?? '';
  const atPos = cursor - query.length - 1;
  if (atPos < 0) return null;
  return { start: atPos, end: cursor, query: query.toLowerCase() };
}

export function ChatPane({
  snapshot,
  room,
  messages,
  workingAgents,
  loadingMessages,
  memberDrawerOpen,
  sidebarCollapsed,
  taskCount,
  playbooks,
  playbookDetailByName,
  playbookUsage,
  isGuest,
  insertMentionRequest,
  t,
  onLoadPlaybookDetail,
  onRecordPlaybookUsage,
  onDraftTaskFromSlash,
  onOpenMobileSidebar,
  onToggleSidebar,
  onToggleDrawer,
  onOpenCreateRoom,
  onOpenInvite,
  onOpenCloseRoom,
  onRequestDismatch,
  onKickGuest,
  onPromoteGuest,
  onChangeGuestPolicy,
  onRevokeInvite,
  onApproveKnock,
  onRejectKnock,
  onApproveAgentWake,
  onDenyAgentWake,
  onCopied,
  onSendMessage,
  onStopAgentTurn,
  onDecideToolApproval,
}: ChatPaneProps) {
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [cursorPos, setCursorPos] = useState(0);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [slashForceOpen, setSlashForceOpen] = useState(false);
  const [slashDismissedKey, setSlashDismissedKey] = useState<string | null>(null);
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const uiLocale: 'zh' | 'en' = t('pb.badgeReadOnly') === 'main 只读' ? 'zh' : 'en';

  const feedRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composerWrapRef = useRef<HTMLDivElement>(null);
  const composerCardRef = useRef<HTMLDivElement>(null);
  const slashPaletteRef = useRef<SlashPaletteHandle>(null);
  const membersAnchorRef = useRef<HTMLDivElement>(null);
  const stickBottomRef = useRef(true);
  const lastRoomIdRef = useRef<string | null>(null);

  const markdownLabels = useMemo<MarkdownLabels>(
    () => ({
      code: {
        copyLabel: t('common.copy'),
        copiedLabel: t('common.copied'),
        toolbarLabels: {
          codeLabel: t('msg.codeTitle'),
          wrapLabel: t('msg.codeWrap'),
          unwrapLabel: t('msg.codeUnwrap'),
        },
      },
      footnotes: t('msg.footnotes'),
    }),
    [t],
  );

  const liveTraceFingerprint = useMemo(
    () =>
      workingAgents
        .map((a) => {
          const steps = a.trace?.steps ?? [];
          const last = steps.at(-1);
          return `${a.agentMemberId}:${a.trace?.status ?? a.status}:${steps.length}:${last?.id ?? ''}:${last?.status ?? ''}:${last?.detail?.length ?? 0}`;
        })
        .join('|'),
    [workingAgents],
  );

  // Auto-scroll on room switch, new messages, and live CoT trace updates when user is near bottom.
  useEffect(() => {
    const el = feedRef.current;
    if (!el) return;
    const roomChanged = lastRoomIdRef.current !== (room?.roomId ?? null);
    if (roomChanged) {
      lastRoomIdRef.current = room?.roomId ?? null;
      stickBottomRef.current = true;
      setShowJumpLatest(false);
      el.scrollTop = el.scrollHeight;
      return;
    }
    if (stickBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [room?.roomId, messages.length, liveTraceFingerprint]);

  const handleFeedScroll = useCallback(() => {
    const el = feedRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = dist < 72;
    stickBottomRef.current = atBottom;
    setShowJumpLatest(!atBottom);
  }, []);

  const jumpToLatest = useCallback(() => {
    const el = feedRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    stickBottomRef.current = true;
    setShowJumpLatest(false);
  }, []);

  // Auto-resize composer textarea cleanly.
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(160, Math.max(24, ta.scrollHeight))}px`;
  }, [draft]);

  const insertMentionToken = useCallback((handle: string) => {
    const token = `@${handle} `;
    setDraft((prev) => {
      const next = prev.length === 0 || /\s$/.test(prev) ? `${prev}${token}` : `${prev} ${token}`;
      requestAnimationFrame(() => {
        const ta = textareaRef.current;
        if (ta) {
          ta.focus();
          ta.setSelectionRange(next.length, next.length);
          setCursorPos(next.length);
        }
      });
      return next;
    });
  }, []);

  useEffect(() => {
    if (!insertMentionRequest) return;
    insertMentionToken(insertMentionRequest.handle);
  }, [insertMentionRequest?.seq, insertMentionRequest?.handle, insertMentionToken]);

  useEffect(() => {
    setMembersOpen(false);
    setSlashForceOpen(false);
    setSlashDismissedKey(null);
  }, [room?.roomId]);

  const mentionQuery = useMemo(
    () => (room ? detectMentionQuery(draft, cursorPos) : null),
    [room, draft, cursorPos],
  );

  const mentionOptions = useMemo<{ agents: RoomMember[]; humans: RoomMember[]; flat: RoomMember[] }>(() => {
    if (!room || !mentionQuery) return { agents: [], humans: [], flat: [] };
    const q = mentionQuery.query;
    const matchFn = (m: RoomMember) =>
      !q || m.handle.toLowerCase().includes(q) || m.displayName.toLowerCase().includes(q);
    const agents = room.members.filter((m) => m.kind === 'agent' && matchFn(m));
    const humans = room.members.filter((m) => m.kind === 'human' && matchFn(m));
    return { agents, humans, flat: [...agents, ...humans] };
  }, [room, mentionQuery]);

  const isClosed = Boolean(room && room.closedAt !== null);

  const slashTrigger = useMemo(
    () => (room && !isClosed ? detectSlashTrigger(draft, cursorPos) : null),
    [room, isClosed, draft, cursorPos],
  );

  const slashDismissKey = slashTrigger
    ? `${slashTrigger.start}:${slashTrigger.end}:${draft}`
    : null;

  useEffect(() => {
    if (slashDismissedKey && slashDismissedKey !== slashDismissKey) {
      setSlashDismissedKey(null);
    }
  }, [slashDismissedKey, slashDismissKey]);

  const slashOpen = Boolean(
    room &&
      !isClosed &&
      mentionOptions.flat.length === 0 &&
      (slashForceOpen || (slashTrigger !== null && slashDismissKey !== slashDismissedKey)),
  );

  const catalogPlaybooks = useMemo(
    () => mergeLivePlaybooksWithCatalog(playbooks?.playbooks),
    [playbooks?.playbooks],
  );

  const closeSlashPalette = useCallback(() => {
    setSlashForceOpen(false);
    if (slashDismissKey) setSlashDismissedKey(slashDismissKey);
  }, [slashDismissKey]);

  const handleInsertSlashCommand = useCallback(
    (command: string) => {
      const { nextDraft, nextCursor } = applySlashCommandToDraft({
        draft,
        trigger: slashTrigger,
        command,
      });
      setDraft(nextDraft);
      setCursorPos(nextCursor);
      setSlashForceOpen(false);
      setSlashDismissedKey(null);
      requestAnimationFrame(() => {
        const ta = textareaRef.current;
        if (ta) {
          ta.focus();
          ta.setSelectionRange(nextCursor, nextCursor);
        }
      });
    },
    [draft, slashTrigger],
  );

  const toggleSlashFromButton = useCallback(() => {
    if (isClosed) return;
    if (slashOpen) {
      closeSlashPalette();
    } else {
      setSlashDismissedKey(null);
      setSlashForceOpen(true);
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  }, [isClosed, slashOpen, closeSlashPalette]);

  useEffect(() => {
    setMentionIdx(0);
  }, [mentionQuery?.query, mentionOptions.flat.length]);

  const applyMentionSelection = useCallback(
    (member: RoomMember) => {
      if (!mentionQuery) return;
      const before = draft.slice(0, mentionQuery.start);
      const after = draft.slice(mentionQuery.end);
      const inserted = `@${member.handle} `;
      const next = `${before}${inserted}${after}`;
      const nextCursor = before.length + inserted.length;
      setDraft(next);
      setCursorPos(nextCursor);
      requestAnimationFrame(() => {
        const ta = textareaRef.current;
        if (ta) {
          ta.focus();
          ta.setSelectionRange(nextCursor, nextCursor);
        }
      });
    },
    [draft, mentionQuery],
  );

  const latestMessage = messages.at(-1);
  const currentHop = latestMessage?.senderKind === 'agent' ? latestMessage.hop : 0;
  const maxHops = room?.maxHops ?? 6;
  const isOwner = Boolean(room && snapshot && room.ownerPeerId === snapshot.self.peerId);
  const isSelfGuestInRoom = Boolean(
    room && snapshot && room.members.some((m) => m.peerId === snapshot.self.peerId && m.isGuest),
  );
  const isSameAccountWithAgent = useCallback(
    (agentPeerId: string): boolean => {
      if (!snapshot) return false;
      if (agentPeerId === snapshot.self.peerId) return true;
      if (isSelfGuestInRoom) return false;
      const peer = snapshot.peers.find((p) => p.peerId === agentPeerId);
      return Boolean(peer && peer.sameAccount);
    },
    [snapshot, isSelfGuestInRoom],
  );

  const roomInvites: readonly RoomInviteRecord[] = useMemo(
    () => (room && snapshot?.roomInvites ? snapshot.roomInvites.filter((inv) => inv.roomId === room.roomId) : []),
    [room?.roomId, snapshot?.roomInvites],
  );
  const activeInvite = roomInvites[0] ?? null;
  const roomKnocks: readonly RoomKnockRecord[] = useMemo(
    () => (room && snapshot?.pendingKnocks ? snapshot.pendingKnocks.filter((k) => k.roomId === room.roomId) : []),
    [room?.roomId, snapshot?.pendingKnocks],
  );
  const roomApprovals: readonly AgentWakeApprovalRecord[] = useMemo(
    () => (room && snapshot?.pendingAgentApprovals ? snapshot.pendingAgentApprovals.filter((a) => a.roomId === room.roomId) : []),
    [room?.roomId, snapshot?.pendingAgentApprovals],
  );

  useEffect(() => {
    if (!activeInvite) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [activeInvite?.inviteId, activeInvite?.expiresAt]);

  const inviteSecsLeft = activeInvite ? Math.max(0, Math.ceil((activeInvite.expiresAt - nowMs) / 1000)) : 0;
  const policyLabel = (policy: GuestAgentPolicy): string => {
    if (policy === 'h2h_only') return t('room.policy.h2h_only');
    if (policy === 'open_a2a') return t('room.policy.open_a2a');
    return t('room.policy.approve_on_mention');
  };
  const cyclePolicy = () => {
    if (!room || !isOwner) return;
    const idx = POLICY_CYCLE.indexOf(room.guestAgentPolicy);
    const next = POLICY_CYCLE[(idx + 1) % POLICY_CYCLE.length]!;
    void onChangeGuestPolicy(room.roomId, next).catch(() => {});
  };

  const handleSubmit = useCallback(async () => {
    if (!room || sending) return;
    const content = draft.trim();
    if (!content) return;
    setSending(true);
    setDraft('');
    setCursorPos(0);
    setSlashForceOpen(false);
    setSlashDismissedKey(null);
    try {
      await onSendMessage(room.roomId, content);
      stickBottomRef.current = true;
    } catch {
      setDraft(content);
    } finally {
      setSending(false);
      textareaRef.current?.focus();
    }
  }, [room, sending, draft, onSendMessage]);

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;

    if (mentionOptions.flat.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setMentionIdx((i) => (i + 1) % mentionOptions.flat.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionIdx((i) => (i - 1 + mentionOptions.flat.length) % mentionOptions.flat.length);
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        const chosen = mentionOptions.flat[mentionIdx];
        if (chosen) {
          e.preventDefault();
          applyMentionSelection(chosen);
          return;
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setCursorPos(0);
        return;
      }
    } else if (slashOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        slashPaletteRef.current?.stepSelection(1);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        slashPaletteRef.current?.stepSelection(-1);
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        slashPaletteRef.current?.toggleMode();
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        slashPaletteRef.current?.confirmInsert();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeSlashPalette();
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSubmit();
    }
  };

  if (!room) {
    return (
      <main className="ta-center">
        <div className="ta-room-header">
          <div className="ta-header-left">
            <button
              type="button"
              className="ta-icon-btn ta-mobile-menu-btn"
              aria-label={t('room.openSidebar')}
              onClick={onOpenMobileSidebar}
            >
              <IconPanelLeftOutlineRegular size={16} />
            </button>
            <Tooltip label={sidebarCollapsed ? t('room.expandSidebar') : t('room.collapseSidebar')} side="bottom">
              <button
                type="button"
                className={`ta-icon-btn ta-desktop-sidebar-toggle${sidebarCollapsed ? ' ta-active' : ''}`}
                data-testid="ta-toggle-sidebar-btn"
                aria-label={sidebarCollapsed ? t('room.expandSidebar') : t('room.collapseSidebar')}
                aria-pressed={sidebarCollapsed}
                onClick={onToggleSidebar}
              >
                <IconPanelLeftOutlineRegular size={15} />
              </button>
            </Tooltip>
            <div className="ta-header-title-wrap">
              <div className="ta-header-title">{t('nav.title')}</div>
            </div>
          </div>
        </div>
        <div className="ta-empty-room">
          <h3>{t('room.selectTitle')}</h3>
          <p>{t('room.selectDesc')}</p>
          <Button variant="primary" size="sm" icon={<IconPlusOutlineRegular size={14} />} onClick={onOpenCreateRoom}>
            {t('sidebar.createRoom')}
          </Button>
        </div>
      </main>
    );
  }

  const hopClass = room.circuitBrokenChainId
    ? 'ta-hop-pill ta-broken'
    : currentHop >= Math.max(1, maxHops - 1)
      ? 'ta-hop-pill ta-warn'
      : 'ta-hop-pill';

  const ownerPeerInfo = peerBadgeInfo(room.ownerPeerId, snapshot);

  return (
    <main className="ta-center">
      <div className="ta-room-header">
        <div className="ta-header-left">
          <button
            type="button"
            className="ta-icon-btn ta-mobile-menu-btn"
            aria-label={t('room.openSidebar')}
            onClick={onOpenMobileSidebar}
          >
            <IconPanelLeftOutlineRegular size={16} />
          </button>
          <Tooltip label={sidebarCollapsed ? t('room.expandSidebar') : t('room.collapseSidebar')} side="bottom">
            <button
              type="button"
              className={`ta-icon-btn ta-desktop-sidebar-toggle${sidebarCollapsed ? ' ta-active' : ''}`}
              data-testid="ta-toggle-sidebar-btn"
              aria-label={sidebarCollapsed ? t('room.expandSidebar') : t('room.collapseSidebar')}
              aria-pressed={sidebarCollapsed}
              onClick={onToggleSidebar}
            >
              <IconPanelLeftOutlineRegular size={15} />
            </button>
          </Tooltip>
          <div className="ta-header-title-wrap">
            <div className="ta-header-title">
              <span className="ta-hash">#</span>
              <span>{room.name}</span>
            </div>
            <div className="ta-header-subtitle">
              {formatTemplate(t('room.membersCount'), { count: room.members.length })}
              {' · '}
              {t('common.owner')}: {ownerPeerInfo.machine}
            </div>
          </div>
        </div>
        <div className="ta-header-right">
          {isOwner && !isClosed && (
            <Tooltip label={t('room.policyTooltip')} side="bottom">
              <button
                type="button"
                className={`ta-policy-pill ta-policy-${room.guestAgentPolicy}`}
                data-testid="ta-guest-policy-select"
                onClick={cyclePolicy}
              >
                {policyLabel(room.guestAgentPolicy)}
              </button>
            </Tooltip>
          )}
          <Pill className={hopClass}>
            {formatTemplate(t('room.hopStatus'), { hop: currentHop, max: maxHops })}
          </Pill>
          {isOwner && !isClosed && (
            <Button
              variant="outline"
              size="sm"
              data-testid="ta-invite-btn"
              icon={<IconPlusOutlineRegular size={13} />}
              onClick={() => onOpenInvite(activeInvite ? 'lan' : 'tailnet')}
            >
              {activeInvite ? t('room.inviteLan') : t('room.invite')}
            </Button>
          )}
          {isOwner && !isClosed && (
            <Button
              variant="ghost"
              size="sm"
              data-testid="ta-close-room-btn"
              onClick={onOpenCloseRoom}
            >
              {t('room.closeRoom')}
            </Button>
          )}
          <div className="ta-members-popover-anchor" ref={membersAnchorRef}>
            <Tooltip label={t('room.membersToggle')} side="bottom">
              <button
                type="button"
                className={`ta-drawer-toggle-btn${membersOpen ? ' ta-active' : ''}`}
                data-testid="ta-toggle-members-btn"
                aria-label={t('room.membersToggle')}
                aria-expanded={membersOpen}
                aria-haspopup="dialog"
                onClick={() => setMembersOpen((v) => !v)}
              >
                <IconUsersOutlineRegular size={14} />
                <span>{room.members.length}</span>
              </button>
            </Tooltip>
            <MembersPopover
              open={membersOpen}
              room={room}
              snapshot={snapshot}
              anchorRef={membersAnchorRef}
              t={t}
              onClose={() => setMembersOpen(false)}
              onMention={insertMentionToken}
              onRequestDismatch={onRequestDismatch}
              onKickGuest={onKickGuest}
              onPromoteGuest={onPromoteGuest}
            />
          </div>
          <Tooltip label={t('room.drawerTasks')} side="bottom">
            <button
              type="button"
              className={`ta-drawer-toggle-btn${memberDrawerOpen ? ' ta-active' : ''}`}
              data-testid="ta-open-tasks-tab"
              aria-label={t('room.drawerTasks')}
              aria-pressed={memberDrawerOpen}
              onClick={onToggleDrawer}
            >
              <IconChecklistOutlineRegular size={14} />
              <span>{taskCount}</span>
            </button>
          </Tooltip>
        </div>
      </div>

      {isClosed && (
        <div className="ta-breaker-banner" data-testid="ta-room-closed-banner">
          <IconWarningOutlineRegular size={14} />
          <span>{t('room.closedBanner')}</span>
        </div>
      )}

      {!isClosed && isOwner && activeInvite && inviteSecsLeft > 0 && (
        <div className="ta-invite-banner" data-testid="ta-active-invite-banner">
          <span className="ta-invite-banner-text">
            {formatTemplate(t('room.activeInviteBar'), {
              code: formatSixDigitSpaced(activeInvite.code),
              time: formatDurationMMSS(inviteSecsLeft),
              used: activeInvite.usedCount,
              max: activeInvite.maxGuests,
            })}
          </span>
          <div className="ta-banner-actions">
            <button
              type="button"
              className="ta-mini-btn"
              onClick={() => {
                void writeClipboard(activeInvite.shareLink).then((ok) => {
                  if (ok) onCopied();
                });
              }}
            >
              <IconCopyOutlineRegular size={11} />
              <span>{t('room.copyLink')}</span>
            </button>
            <button
              type="button"
              className="ta-mini-btn ta-danger"
              data-testid="ta-revoke-invite-banner-btn"
              onClick={() => void onRevokeInvite(activeInvite.inviteId).catch(() => {})}
            >
              {t('room.revokeInvite')}
            </button>
          </div>
        </div>
      )}

      {!isClosed && isOwner && roomKnocks.map((knock) => (
        <div key={knock.knockId} className="ta-action-banner" data-testid={`ta-knock-banner-${knock.knockId}`}>
          <span className="ta-action-banner-text">
            {formatTemplate(t('room.knockBanner'), { guest: knock.guestDisplayName, room: room.name })}
          </span>
          <div className="ta-banner-actions">
            <button
              type="button"
              className="ta-mini-btn ta-primary"
              data-testid={`ta-knock-allow-${knock.knockId}`}
              onClick={() => void onApproveKnock(knock.knockId).catch(() => {})}
            >
              {t('room.knockAllow')}
            </button>
            <button
              type="button"
              className="ta-mini-btn ta-danger"
              data-testid={`ta-knock-reject-${knock.knockId}`}
              onClick={() => void onRejectKnock(knock.knockId).catch(() => {})}
            >
              {t('room.knockReject')}
            </button>
          </div>
        </div>
      ))}

      {!isClosed && isOwner && roomApprovals.map((approval) => (
        <div key={approval.approvalId} className="ta-action-banner ta-approval" data-testid={`ta-approval-banner-${approval.approvalId}`}>
          <span className="ta-action-banner-text">
            {formatTemplate(t('room.approvalBanner'), {
              guest: approval.guestDisplayName,
              agent: approval.targetAgentHandle,
              snippet: approval.promptSnippet,
            })}
          </span>
          <div className="ta-banner-actions">
            <button
              type="button"
              className="ta-mini-btn ta-primary"
              data-testid={`ta-approval-run-${approval.approvalId}`}
              onClick={() => void onApproveAgentWake(approval.approvalId).catch(() => {})}
            >
              {t('room.approvalRun')}
            </button>
            <button
              type="button"
              className="ta-mini-btn ta-danger"
              data-testid={`ta-approval-deny-${approval.approvalId}`}
              onClick={() => void onDenyAgentWake(approval.approvalId).catch(() => {})}
            >
              {t('room.approvalDeny')}
            </button>
          </div>
        </div>
      ))}

      {room.circuitBrokenChainId && (
        <div className="ta-breaker-banner">
          <IconWarningOutlineRegular size={14} />
          <span>{t('room.circuitBroken')}</span>
        </div>
      )}

      <div className="ta-feed-wrap">
        <div className="ta-feed" ref={feedRef} onScroll={handleFeedScroll} data-testid="ta-message-feed">
          {loadingMessages && messages.length === 0 && workingAgents.length === 0 ? (
            <div className="ta-empty-room"><p>{t('common.loading')}</p></div>
          ) : messages.length === 0 && workingAgents.length === 0 ? (
            <div className="ta-empty-room">
              <h3>#{room.name}</h3>
              <p>{t('room.empty')}</p>
            </div>
          ) : (
            <>
              {messages.map((msg, idx) => {
                if (msg.senderKind === 'system') {
                  const lower = msg.content.toLowerCase();
                  const isWarnNotice =
                    lower.includes('circuit breaker') ||
                    lower.includes('timed out') ||
                    lower.includes('failed while processing');
                  return (
                    <div key={msg.messageId} className="ta-system-row">
                      <span className="ta-system-line" />
                      <span className={`ta-system-pill${isWarnNotice ? ' ta-warn' : ''}`}>
                        {isWarnNotice && <IconWarningOutlineRegular size={13} />}
                        <span>{msg.content}</span>
                      </span>
                      <span className="ta-system-line" />
                    </div>
                  );
                }

                const prev = messages[idx - 1];
                const grouped = shouldGroupMessage(prev, msg, room);
                const member = resolveMessageMember(msg, room);
                const effectiveMemberId = member?.memberId ?? msg.senderMemberId;
                const effectiveHandle = member?.handle ?? msg.senderHandle;
                const displayName = memberDisplayName(member, msg.senderHandle);
                const devicePeerId = msg.senderDevicePeerId ?? msg.senderPeerId;
                const peerInfo = peerBadgeInfo(devicePeerId, snapshot);
                const deviceName = msg.senderDeviceName || peerInfo.machine;
                const isAgent = msg.senderKind === 'agent';
                const isMultiDeviceHuman = !isAgent && Boolean(member && (member.devicePeerIds?.length ?? 0) > 1);
                const isH2hZeroToken = msg.senderKind === 'human' && msg.mentions.length === 0;

                return (
                  <article
                    key={msg.messageId}
                    data-testid={`ta-msg-${msg.seq}`}
                    className={`ta-msg-row${grouped ? '' : ' ta-group-start'}${isAgent ? ' ta-kind-agent' : ''}`}
                  >
                    <div className="ta-msg-gutter">
                      {grouped ? (
                        <span className="ta-hover-time">{formatGutterTime(msg.createdAt)}</span>
                      ) : (
                        <div
                          className={`ta-avatar${isAgent ? ' ta-agent' : ''}`}
                          style={{ background: avatarBackground(effectiveMemberId) }}
                          aria-hidden="true"
                        >
                          {avatarInitials(displayName)}
                        </div>
                      )}
                    </div>
                    <div className="ta-msg-content">
                      {!grouped && (
                        <div className="ta-msg-head">
                          <span className="ta-msg-author">{displayName}</span>
                          <Tag tone={isAgent ? 'info' : 'neutral'}>
                            {isAgent ? t('msg.agent') : t('msg.human')}
                          </Tag>
                          {member?.isGuest && <Tag tone="warning">{t('msg.guest')}</Tag>}
                          <span className="ta-msg-handle">@{effectiveHandle}</span>
                          <span className={isMultiDeviceHuman ? 'ta-msg-via' : 'ta-msg-machine'}>
                            {isMultiDeviceHuman
                              ? formatTemplate(t('msg.viaDevice'), { device: deviceName })
                              : deviceName}
                          </span>
                          <span className="ta-msg-time">{formatShortTime(msg.createdAt)}</span>
                          {isH2hZeroToken && (
                            <span className="ta-msg-token-chip">{t('msg.zeroTokens')}</span>
                          )}
                          {isAgent && (
                            <Tag tone={msg.hop >= msg.maxHops ? 'danger' : 'success'}>
                              {formatTemplate(t('msg.hopBadge'), { hop: msg.hop, max: msg.maxHops })}
                            </Tag>
                          )}
                        </div>
                      )}
                      {isAgent && msg.trace && msg.trace.steps.length > 0 && (
                        <ChainOfThoughtCard
                          mode="completed"
                          trace={msg.trace}
                          testIdPrefix={`ta-cot-completed-${msg.seq}`}
                          t={t}
                        />
                      )}
                      <MessageBody
                        content={msg.content}
                        members={room.members}
                        markdownLabels={markdownLabels}
                        onMentionClick={insertMentionToken}
                      />
                    </div>
                  </article>
                );
              })}

              {workingAgents.map((status) => {
                const member = room.members.find((m) => m.memberId === status.agentMemberId);
                const displayName = memberDisplayName(member, status.agentHandle);
                const peerInfo = peerBadgeInfo(status.peerId, snapshot);
                const canStop = !isClosed && !isSelfGuestInRoom && (isOwner || isSameAccountWithAgent(status.peerId));
                const canApprove = !isClosed && !isSelfGuestInRoom && isSameAccountWithAgent(status.peerId);
                const liveTrace: AgentExecutionTrace = status.trace ?? {
                  status: 'running',
                  startedAt: status.startedAt,
                  agentMemberId: status.agentMemberId,
                  agentHandle: status.agentHandle,
                  agentDisplayName: displayName,
                  steps: [
                    {
                      id: 'fallback_running',
                      kind: status.phase && status.phase !== 'thinking' ? 'tool' : 'thinking',
                      title: status.phase && status.phase !== 'thinking' ? status.phase : 'Thinking',
                      status: 'running',
                      startedAt: status.startedAt,
                    },
                  ],
                };
                return (
                  <article
                    key={`live-cot-${status.agentMemberId}`}
                    className="ta-msg-row ta-group-start ta-kind-agent ta-live-cot-row"
                    data-testid={`ta-live-cot-${status.agentHandle}`}
                  >
                    <div className="ta-msg-gutter">
                      <div
                        className="ta-avatar ta-agent"
                        style={{ background: avatarBackground(status.agentMemberId) }}
                        aria-hidden="true"
                      >
                        {avatarInitials(displayName)}
                      </div>
                    </div>
                    <div className="ta-msg-content">
                      <div className="ta-msg-head">
                        <span className="ta-msg-author">{displayName}</span>
                        <Tag tone="info">{t('msg.agent')}</Tag>
                        <span className="ta-msg-handle">@{status.agentHandle}</span>
                        <span className="ta-msg-machine">{peerInfo.machine}</span>
                      </div>
                      <ChainOfThoughtCard
                        mode="live"
                        trace={liveTrace}
                        phase={status.phase}
                        canStop={canStop}
                        canApprove={canApprove}
                        testIdPrefix="ta-cot-live-card"
                        t={t}
                        onStop={() => onStopAgentTurn(room.roomId, status.agentMemberId, status.agentHandle)}
                        onDecideApproval={(approvalId, decision) =>
                          onDecideToolApproval(room.roomId, status.agentMemberId, approvalId, decision)
                        }
                      />
                    </div>
                  </article>
                );
              })}
            </>
          )}
        </div>

        {showJumpLatest && (
          <div className="ta-jump-latest">
            <Button variant="outline" size="sm" onClick={jumpToLatest}>
              {t('room.jumpLatest')}
            </Button>
          </div>
        )}
      </div>

      <div className="ta-composer-wrap" ref={composerWrapRef}>
        {mentionOptions.flat.length > 0 && (
          <div className="ta-mention-menu" role="listbox" data-testid="ta-mention-menu">
            {mentionOptions.agents.length > 0 && (
              <>
                <div className="ta-mention-group">{t('composer.mentionAgents')}</div>
                {mentionOptions.agents.map((m) => {
                  const flatIdx = mentionOptions.flat.indexOf(m);
                  const peerInfo = peerBadgeInfo(m.peerId, snapshot);
                  return (
                    <button
                      key={m.memberId}
                      type="button"
                      role="option"
                      aria-selected={flatIdx === mentionIdx}
                      className={`ta-mention-option${flatIdx === mentionIdx ? ' ta-selected' : ''}`}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applyMentionSelection(m);
                      }}
                    >
                      <span className="ta-mention-option-main">
                        <Tag tone="info">{t('msg.agent')}</Tag>
                        <span className="ta-mention-option-handle">@{m.handle}</span>
                        <span className="ta-mention-option-name">{peerInfo.machine}</span>
                      </span>
                      <Tag tone="neutral">{peerInfo.label}</Tag>
                    </button>
                  );
                })}
              </>
            )}
            {mentionOptions.humans.length > 0 && (
              <>
                <div className="ta-mention-group">{t('composer.mentionHumans')}</div>
                {mentionOptions.humans.map((m) => {
                  const flatIdx = mentionOptions.flat.indexOf(m);
                  const humanInfo = resolveHumanDevicesInfo(m, snapshot);
                  const badgeText = humanInfo.deviceIds.length > 1
                    ? formatTemplate(t('drawer.devicesCount'), { count: humanInfo.deviceIds.length })
                    : humanInfo.primaryLabel;
                  return (
                    <button
                      key={m.memberId}
                      type="button"
                      role="option"
                      aria-selected={flatIdx === mentionIdx}
                      className={`ta-mention-option${flatIdx === mentionIdx ? ' ta-selected' : ''}`}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applyMentionSelection(m);
                      }}
                    >
                      <span className="ta-mention-option-main">
                        <Tag tone="neutral">{t('msg.human')}</Tag>
                        <span className="ta-mention-option-handle">@{m.handle}</span>
                        <span className="ta-mention-option-name">{memberDisplayName(m, m.handle)}</span>
                      </span>
                      <Tag tone={humanInfo.deviceIds.length > 1 ? 'info' : 'neutral'}>{badgeText}</Tag>
                    </button>
                  );
                })}
              </>
            )}
          </div>
        )}

        <SlashCommandPalette
          ref={slashPaletteRef}
          open={slashOpen}
          anchorRef={composerCardRef}
          containerRef={composerWrapRef}
          preSlashText={slashTrigger?.preSlashText ?? draft.replace(/@[a-zA-Z0-9_-]+/g, ' ').trim()}
          postSlashQuery={slashTrigger?.postSlashQuery ?? ''}
          playbooks={catalogPlaybooks}
          playbookDetailByName={playbookDetailByName}
          playbookUsage={playbookUsage}
          isGuest={isGuest}
          roomClosed={isClosed}
          locale={uiLocale}
          t={t}
          onLoadPlaybookDetail={onLoadPlaybookDetail}
          onRecordPlaybookUsage={onRecordPlaybookUsage}
          onInsertCommand={handleInsertSlashCommand}
          onDraftTask={onDraftTaskFromSlash}
          onClose={closeSlashPalette}
        />

        <div className="ta-composer-card" ref={composerCardRef}>
          <div className="ta-composer-input-row">
            <Tooltip label={t('slash.triggerTooltip')} side="top">
              <button
                type="button"
                className={`ta-slash-trigger-btn${slashOpen ? ' ta-active' : ''}`}
                data-testid="ta-slash-trigger-btn"
                aria-label={t('slash.triggerAria')}
                aria-expanded={slashOpen}
                disabled={isClosed}
                onMouseDown={(e) => e.preventDefault()}
                onClick={toggleSlashFromButton}
              >
                /
              </button>
            </Tooltip>
            <textarea
              ref={textareaRef}
              className="ta-composer-textarea"
              data-testid="ta-composer-input"
              rows={1}
              value={draft}
              disabled={isClosed}
              placeholder={isClosed
                ? t('room.closedBanner')
                : formatTemplate(t('composer.placeholder'), { room: room.name })}
              onChange={(e) => {
                setDraft(e.target.value);
                setCursorPos(e.target.selectionStart ?? e.target.value.length);
              }}
              onClick={(e) => {
                setCursorPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
              }}
              onKeyUp={(e) => {
                setCursorPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
              }}
              onKeyDown={handleKeyDown}
            />
            <Button
              variant="primary"
              size="sm"
              data-testid="ta-send-btn"
              disabled={isClosed || sending || draft.trim().length === 0}
              onClick={() => void handleSubmit()}
            >
              {t('composer.send')}
            </Button>
          </div>
        </div>
      </div>
    </main>
  );
}
