import type { AgentRole, PanelSessionEntry, Room, RoomKind } from "../api/types.ts";

export function formatCompactNumber(n: number): string {
  if (!Number.isFinite(n) || n === 0) return "0";
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (abs >= 10_000) return `${(n / 1_000).toFixed(0)}k`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatCost(costUsd: number): string {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return "$0.00";
  if (costUsd < 0.01) return `$${costUsd.toFixed(4)}`;
  return `$${costUsd.toFixed(2)}`;
}

export function formatRelativeTime(ts: number): string {
  if (!ts) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 10) return "now";
  if (diffSec < 60) return `${diffSec}s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d`;
}

export function formatClockTime(ts: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

export function middleTruncate(text: string, maxChars: number): string {
  if (!text || text.length <= maxChars) return text;
  if (maxChars <= 5) return text.slice(0, maxChars);
  const keep = maxChars - 1;
  const head = Math.ceil(keep * 0.56);
  const tail = Math.floor(keep * 0.44);
  return `${text.slice(0, head)}…${text.slice(text.length - tail)}`;
}

export function shortWorkdir(workdirPath: string, workspaceSlug: string): string {
  if (!workdirPath) return workspaceSlug;
  const wtMatch = /worktrees\/([^/]+)/.exec(workdirPath);
  if (wtMatch?.[1]) {
    return `${workspaceSlug}/${wtMatch[1]}`;
  }
  const parts = workdirPath.replace(/\/+$/, "").split("/").filter(Boolean);
  const last = parts.at(-1);
  if (!last || last === workspaceSlug) return workspaceSlug;
  return `${workspaceSlug}/${last}`;
}

export function shortPlanHash(hash: string): string {
  if (!hash) return "";
  return hash.length <= 12 ? hash : `${hash.slice(0, 6)}…${hash.slice(-4)}`;
}

export type RoomDisplayCategory = "direct" | "room" | "brain" | "auto";

export function classifyRoom(room: Room): RoomDisplayCategory {
  if (room.kind === "brain_to_brain") return "brain";
  if (room.kind === "automation") return "auto";
  const sessionCount = room.participants.filter((p) => p.kind === "session").length;
  if (room.id.startsWith("room_direct_") || sessionCount <= 1) {
    return "direct";
  }
  return "room";
}

export function roomCategoryLabel(cat: RoomDisplayCategory): string {
  switch (cat) {
    case "direct":
      return "Direct";
    case "room":
      return "Room";
    case "brain":
      return "Brain";
    case "auto":
      return "Auto";
  }
}


export function isSessionNeedsHuman(s: PanelSessionEntry): boolean {
  return s.pendingApprovalCount > 0 || s.semanticState === "waiting_human";
}

/**
 * Attention-priority ordering per UI rules:
 * 1. Needs human (pending approvals / waiting_human)
 * 2. Actively running
 * 3. Active / under_review / changes_req / idle
 * 4. Hibernated / archived / abandoned
 */
export function sortSessionsByAttention(sessions: PanelSessionEntry[]): PanelSessionEntry[] {
  const rank = (s: PanelSessionEntry): number => {
    if (isSessionNeedsHuman(s)) return 0;
    if (s.physicalState === "crashed") return 1;
    if (s.physicalState === "running" || s.physicalState === "spawning") return 2;
    if (s.semanticState === "archived" || s.semanticState === "abandoned") return 5;
    if (s.physicalState === "hibernated" || s.physicalState === "closed") return 4;
    return 3;
  };
  return [...sessions].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    return b.lastActiveAt - a.lastActiveAt;
  });
}

export function getParticipantDisplayName(p: {
  kind: "human" | "session";
  id: string;
  workdirSlug?: string;
  role?: string;
}): string {
  if (p.kind === "human") return "You";
  if (p.workdirSlug && p.role) return `${p.workdirSlug}.${p.role}`;
  if (p.workdirSlug) return p.workdirSlug;
  if (p.role) return p.role;
  return p.id;
}

export function getParticipantInitials(p: {
  kind: "human" | "session";
  id: string;
  workdirSlug?: string;
  role?: string;
}): string {
  if (p.kind === "human") return "H";
  const source = p.workdirSlug ?? p.role ?? p.id;
  const clean = source.replace(/[^a-zA-Z0-9]/g, "");
  return (clean.slice(0, 2) || "AG").toUpperCase();
}

export function defaultModelForRole(role: AgentRole): string {
  if (role === "chat") return "deepseek/deepseek-flash";
  return "google-ai-ultra/gemini-4-neon";
}

export interface TriggerEventDisplayFields {
  triggerName?: string;
  triggerKind?: string;
  dedupeKey?: string;
}

export function extractTriggerEventFields(
  payload: Record<string, unknown> | null | undefined,
): TriggerEventDisplayFields | null {
  if (!payload || typeof payload !== "object") return null;
  const trig = (
    payload.triggerEvent && typeof payload.triggerEvent === "object"
      ? payload.triggerEvent
      : payload
  ) as Record<string, unknown>;
  const triggerName =
    typeof trig.triggerName === "string" && trig.triggerName.trim().length > 0
      ? trig.triggerName.trim()
      : undefined;
  const triggerKind =
    typeof trig.triggerKind === "string" && trig.triggerKind.trim().length > 0
      ? trig.triggerKind.trim()
      : undefined;
  const dedupeKey =
    typeof trig.dedupeKey === "string" && trig.dedupeKey.trim().length > 0
      ? trig.dedupeKey.trim()
      : undefined;
  if (!triggerName && !triggerKind && !dedupeKey) return null;
  return { triggerName, triggerKind, dedupeKey };
}
