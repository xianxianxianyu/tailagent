import { ArrowUp, AtSign, Users } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api/client.ts";
import type {
  PendingApproval,
  PendingDecisionRecord,
  PlanRecord,
  PlanWithWorkspace,
  Room,
  RoomEnvelope,
  RoomMessageType,
  WorkspaceListItem,
} from "../api/types.ts";
import {
  classifyRoom,
  extractTriggerEventFields,
  formatClockTime,
  getParticipantDisplayName,
  roomCategoryLabel,
  shortPlanHash,
} from "../utils/format.ts";
import {
  ApprovalCard,
  DecisionCard,
  extractMediaBrief,
  MediaBriefCard,
  PlanConfirmCard,
} from "./InlineCards.tsx";
import { MarkdownView } from "./MarkdownView.tsx";

interface ChatColumnProps {
  room: Room | null;
  messages: RoomEnvelope[];
  workspaces: WorkspaceListItem[];
  awaitingPlans: PlanWithWorkspace[];
  resolvedPlans: Record<string, PlanRecord>;
  pendingApprovals: PendingApproval[];
  decisions: PendingDecisionRecord[];
  loading: boolean;
  error: string | null;
  sseConnected: boolean;
  onOpenSession: (sessionId: string) => void;
  onActionCompleted: () => void;
}

const ENVELOPE_BADGE_TYPES: Partial<Record<RoomMessageType, true>> = {
  trigger_event: true,
  intent: true,
  artifact_ref: true,
  verdict: true,
};

export function ChatColumn({
  room,
  messages,
  workspaces,
  awaitingPlans,
  resolvedPlans,
  pendingApprovals,
  decisions,
  loading,
  error,
  sseConnected,
  onOpenSession,
  onActionCompleted,
}: ChatColumnProps) {
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIdx, setMentionIdx] = useState(0);
  const endRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const hadSseConnectionRef = useRef(false);
  if (sseConnected) {
    hadSseConnectionRef.current = true;
  }
  const showSseReconnecting = !sseConnected && hadSseConnectionRef.current;

  const roomWorkspaceIds = useMemo(() => {
    if (!room) return new Set<string>();
    const ids = new Set<string>([room.ownerWorkdirId]);
    for (const p of room.participants) {
      if (p.workdirSlug) {
        const ws = workspaces.find((w) => w.slug === p.workdirSlug);
        if (ws) ids.add(ws.id);
      }
    }
    return ids;
  }, [room, workspaces]);

  const ownerWs = useMemo(
    () => (room ? workspaces.find((w) => w.id === room.ownerWorkdirId) ?? null : null),
    [room, workspaces],
  );

  // Show awaiting plans & approvals relevant to the active room (or all if viewing Home room)
  const relevantPlans = useMemo(() => {
    if (!room) return [];
    if (ownerWs?.kind === "home") return awaitingPlans;
    return awaitingPlans.filter((p) => roomWorkspaceIds.has(p.workdirId));
  }, [room, ownerWs, awaitingPlans, roomWorkspaceIds]);

  const relevantApprovals = useMemo(() => {
    if (!room) return [];
    if (ownerWs?.kind === "home") return pendingApprovals;
    return pendingApprovals.filter((a) => roomWorkspaceIds.has(a.workdirId));
  }, [room, ownerWs, pendingApprovals, roomWorkspaceIds]);

  const roomWorkspaceSlugs = useMemo(() => {
    const slugs = new Set<string>();
    if (ownerWs?.slug) slugs.add(ownerWs.slug);
    if (room) {
      for (const p of room.participants) {
        if (p.workdirSlug) slugs.add(p.workdirSlug);
      }
    }
    return slugs;
  }, [room, ownerWs]);

  const relevantDecisions = useMemo(() => {
    if (!room) return [];
    const isHomeDirect = room.id === "room_direct_home" || ownerWs?.kind === "home";
    const matched = isHomeDirect
      ? decisions
      : decisions.filter(
          (d) =>
            d.roomId === room.id ||
            (d.status === "open" && roomWorkspaceSlugs.has(d.workspaceSlug)),
        );
    const open = matched.filter((d) => d.status === "open");
    const closed = matched.filter((d) => d.status !== "open").slice(0, 6);
    return [...open, ...closed];
  }, [room, ownerWs, decisions, roomWorkspaceSlugs]);

  const renderedDecisionIds = useMemo(
    () => new Set(relevantDecisions.map((d) => d.id)),
    [relevantDecisions],
  );

  // Deduplicate raw system `[Decision Parked]` text walls when the interactive DecisionCard is already rendered.
  const visibleMessages = useMemo(
    () =>
      messages.filter((msg) => {
        if (msg.senderKind === "system" && msg.messageType === "decision") {
          const payload = msg.structuredPayload;
          const nestedDec =
            payload && typeof payload.decision === "object" && payload.decision !== null
              ? (payload.decision as { id?: unknown })
              : null;
          const decId =
            typeof payload?.decisionId === "string"
              ? payload.decisionId
              : typeof nestedDec?.id === "string"
                ? nestedDec.id
                : null;
          if (decId && renderedDecisionIds.has(decId)) {
            return false;
          }
        }
        return true;
      }),
    [messages, renderedDecisionIds],
  );

  const mentionCandidates = useMemo(() => {
    if (!room) return [];
    return room.participants
      .filter((p) => p.kind === "session")
      .map((p) => {
        const handle =
          p.workdirSlug && p.role
            ? `${p.workdirSlug}.${p.role}`
            : p.workdirSlug || p.role || p.id;
        return {
          id: p.id,
          handle,
          label: getParticipantDisplayName(p),
          role: p.role ?? "session",
        };
      });
  }, [room]);

  const filteredMentions = useMemo(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    return mentionCandidates.filter(
      (c) =>
        c.handle.toLowerCase().includes(q) ||
        c.label.toLowerCase().includes(q) ||
        c.role.toLowerCase().includes(q),
    );
  }, [mentionCandidates, mentionQuery]);

  // Auto-scroll when room or message count changes
  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [room?.id, messages.length, relevantPlans.length, relevantApprovals.length, relevantDecisions.length]);

  const updateMentionTrigger = (value: string, cursor: number) => {
    const before = value.slice(0, cursor);
    const match = /(?:^|\s)@([a-zA-Z0-9._:-]*)$/.exec(before);
    if (match) {
      setMentionQuery(match[1] ?? "");
      setMentionIdx(0);
    } else {
      setMentionQuery(null);
    }
  };

  const insertMention = (handle: string) => {
    const el = textareaRef.current;
    const cursor = el?.selectionStart ?? draft.length;
    const before = draft.slice(0, cursor);
    const after = draft.slice(cursor);
    const replaced = before.replace(/(^|\s)@([a-zA-Z0-9._:-]*)$/, (_full, lead: string) => {
      return `${lead}@${handle} `;
    });
    const next = replaced + after;
    setDraft(next);
    setMentionQuery(null);
    requestAnimationFrame(() => {
      if (el) {
        el.focus();
        el.setSelectionRange(replaced.length, replaced.length);
      }
    });
  };

  const handleSend = async () => {
    if (!room || !draft.trim() || sending || room.archivedAt !== null) return;
    const body = draft.trim();
    setSending(true);
    setSendError(null);
    try {
      await api.postRoomMessage(room.id, { body });
      setDraft("");
      setMentionQuery(null);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const resolveSenderName = (msg: RoomEnvelope): string => {
    if (msg.senderKind === "human") return "You";
    if (msg.senderKind === "trigger") return `trigger:${msg.senderId}`;
    if (msg.senderKind === "system") return "system";
    const found = room?.participants.find((p) => p.id === msg.senderId);
    if (found) return getParticipantDisplayName(found);
    return msg.senderId;
  };

  const category = room ? classifyRoom(room) : null;
  const participantCount = room?.participants.length ?? 0;

  return (
    <main className="chat-area">
      {/* Minimal top bar: ONLY active Room name, subtle kind tag, participant count */}
      <header className="chat-topbar">
        <div className="chat-topbar-inner">
          {room ? (
            <>
              <div className="chat-topbar-left">
                <h1 className="chat-room-title">{room.name}</h1>
                {category ? (
                  <span className="room-kind-tag">{roomCategoryLabel(category)}</span>
                ) : null}
                {room.archivedAt !== null ? (
                  <span className="room-kind-tag">Archived</span>
                ) : null}
              </div>
              <div className="chat-topbar-right tabular" title="Participants">
                <Users size={13} strokeWidth={1.75} />
                <span>{participantCount}</span>
              </div>
            </>
          ) : (
            <div className="chat-topbar-left">
              <h1 className="chat-room-title">{loading ? "Loading…" : "TailAgent"}</h1>
            </div>
          )}
        </div>
      </header>

      {/* Scrollable centered timeline */}
      <div className="chat-scroll">
        <div className="chat-column">
          {error ? (
            <div className="inline-error chat-status-banner" role="alert" data-testid="connection-banner">
              Unable to reach daemon: {error}
            </div>
          ) : showSseReconnecting ? (
            <div className="inline-warning chat-status-banner" role="status" data-testid="connection-banner">
              Live event stream disconnected — reconnecting…
            </div>
          ) : null}

          {loading ? (
            <div className="single-skeleton">
              <div className="skeleton-bar" />
            </div>
          ) : !room ? (
            <div className="empty-state">Select a room to begin.</div>
          ) : (
            <>
              {messages.length === 0 &&
              relevantPlans.length === 0 &&
              relevantApprovals.length === 0 &&
              relevantDecisions.length === 0 ? (
                <div className="empty-state">
                  No messages yet. Mention a participant with{" "}
                  <span className="mono">@</span> or send a prompt.
                </div>
              ) : null}

              <div className="message-stream">
                {visibleMessages.map((msg) => {
                  const isHuman = msg.senderKind === "human";
                  const showEnvelopeBadge = Boolean(ENVELOPE_BADGE_TYPES[msg.messageType]);
                  const payload = msg.structuredPayload;
                  const payloadPlanId =
                    payload && typeof payload.planId === "string" ? payload.planId : null;
                  const resolvedPlan = payloadPlanId ? resolvedPlans[payloadPlanId] : undefined;
                  const triggerFields =
                    msg.messageType === "trigger_event"
                      ? extractTriggerEventFields(payload)
                      : null;
                  const mediaBrief = extractMediaBrief(
                    msg,
                    ownerWs?.kind === "home" ? "_auto" : ownerWs?.slug,
                  );

                  return (
                    <article
                      key={msg.id}
                      className={`msg-row ${isHuman ? "msg-human" : "msg-agent"}`}
                    >
                      <div className="msg-meta">
                        <span className="msg-sender">{resolveSenderName(msg)}</span>
                        {showEnvelopeBadge ? (
                          <span
                            className={`envelope-badge envelope-${msg.messageType} mono`}
                          >
                            {msg.messageType}
                          </span>
                        ) : null}
                        {msg.hopCount > 0 ? (
                          <span className="msg-hop mono">hop {msg.hopCount}</span>
                        ) : null}
                        <span className="msg-time tabular">
                          {formatClockTime(msg.createdAt)}
                        </span>
                      </div>

                      <div className="msg-body">
                        <MarkdownView content={msg.body} />
                      </div>

                      {mediaBrief ? <MediaBriefCard brief={mediaBrief} /> : null}

                      {triggerFields ? (
                        <div className="envelope-payload mono" data-testid={`trigger-payload-${msg.id}`}>
                          {triggerFields.triggerName ? (
                            <span>trigger={triggerFields.triggerName}</span>
                          ) : null}
                          {triggerFields.triggerKind ? (
                            <span>kind={triggerFields.triggerKind}</span>
                          ) : null}
                          {triggerFields.dedupeKey ? (
                            <span>key={triggerFields.dedupeKey}</span>
                          ) : null}
                        </div>
                      ) : null}

                      {resolvedPlan ? (
                        <div className="resolved-inline-note mono">
                          Plan {shortPlanHash(resolvedPlan.planHash)} · {resolvedPlan.status}
                        </div>
                      ) : null}
                    </article>
                  );
                })}
              </div>

              {/* Inline actionable decision cards */}
              {relevantPlans.length > 0 ||
              relevantApprovals.length > 0 ||
              relevantDecisions.length > 0 ? (
                <div className="inline-decisions">
                  {relevantDecisions.map((dec) => (
                    <DecisionCard
                      key={dec.id}
                      decision={dec}
                      onResolved={onActionCompleted}
                    />
                  ))}
                  {relevantApprovals.map((appr) => (
                    <ApprovalCard
                      key={appr.id}
                      approval={appr}
                      onOpenSession={onOpenSession}
                      onResolved={onActionCompleted}
                    />
                  ))}
                  {relevantPlans.map((plan) => (
                    <PlanConfirmCard
                      key={plan.id}
                      plan={plan}
                      onResolved={onActionCompleted}
                    />
                  ))}
                </div>
              ) : null}

              <div ref={endRef} />
            </>
          )}
        </div>
      </div>

      {/* Composer */}
      {room ? (
        <div className="composer-dock">
          <div className="chat-column">
            {sendError ? <div className="inline-error">{sendError}</div> : null}

            <div className="composer-shell">
              {filteredMentions.length > 0 ? (
                <div className="mention-popover" role="listbox" aria-label="Mention participant">
                  {filteredMentions.map((cand, idx) => (
                    <button
                      key={cand.id}
                      type="button"
                      role="option"
                      aria-selected={idx === mentionIdx}
                      className={`mention-option ${idx === mentionIdx ? "is-selected" : ""}`}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        insertMention(cand.handle);
                      }}
                    >
                      <span className="mono">@{cand.handle}</span>
                      <span className="mention-role">{cand.role}</span>
                    </button>
                  ))}
                </div>
              ) : null}

              <textarea
                ref={textareaRef}
                className="composer-input"
                rows={1}
                placeholder={
                  room.archivedAt !== null
                    ? "Room is archived"
                    : `Message ${room.name}… (type @ to mention)`
                }
                disabled={room.archivedAt !== null || sending}
                value={draft}
                onChange={(e) => {
                  const val = e.target.value;
                  setDraft(val);
                  updateMentionTrigger(val, e.target.selectionStart);
                }}
                onKeyDown={(e) => {
                  if (filteredMentions.length > 0) {
                    if (e.key === "ArrowDown") {
                      e.preventDefault();
                      setMentionIdx((i) => (i + 1) % filteredMentions.length);
                      return;
                    }
                    if (e.key === "ArrowUp") {
                      e.preventDefault();
                      setMentionIdx(
                        (i) => (i - 1 + filteredMentions.length) % filteredMentions.length,
                      );
                      return;
                    }
                    if (e.key === "Enter" || e.key === "Tab") {
                      e.preventDefault();
                      const chosen = filteredMentions[mentionIdx];
                      if (chosen) insertMention(chosen.handle);
                      return;
                    }
                    if (e.key === "Escape") {
                      setMentionQuery(null);
                      return;
                    }
                  }
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleSend();
                  }
                }}
              />

              <div className="composer-controls">
                {mentionCandidates.length > 0 ? (
                  <button
                    type="button"
                    className="icon-btn-subtle"
                    title="Insert @mention"
                    disabled={room.archivedAt !== null}
                    onClick={() => {
                      const next =
                        draft.length > 0 && !draft.endsWith(" ")
                          ? `${draft} @`
                          : `${draft}@`;
                      setDraft(next);
                      setMentionQuery("");
                      setMentionIdx(0);
                      textareaRef.current?.focus();
                    }}
                  >
                    <AtSign size={14} strokeWidth={1.75} />
                  </button>
                ) : null}

                <button
                  type="button"
                  className="composer-send-btn"
                  aria-label="Send message"
                  disabled={!draft.trim() || sending || room.archivedAt !== null}
                  onClick={() => void handleSend()}
                >
                  <ArrowUp size={15} strokeWidth={2} />
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </main>
  );
}
