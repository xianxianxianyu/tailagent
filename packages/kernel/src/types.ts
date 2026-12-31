export type PlaneKind =
  | "workspace_truth"
  | "execution_runtime"
  | "headless_core"
  | "ui_shell";

export type WorkdirKind = "home" | "project";

export interface WorkdirLayout {
  rootPath: string;
  configDir: string;
  stateDir: string;
  workspaceConfigPath: string;
  workspaceDbPath: string;
  procDir: string;
  runsDir: string;
  worktreesDir: string;
}

export interface Workdir {
  id: string;
  slug: string;
  kind: WorkdirKind;
  repoPath: string | null;
  defaultBranch: string | null;
  layout: WorkdirLayout;
  chatSessionId: string;
  directorSessionId: string | null;
  createdAt: number;
}

export type AgentRole =
  | "chat"
  | "director"
  | "planner"
  | "researcher"
  | "reviewer"
  | "verifier"
  | "coder"
  | "writer"
  | "media";

export type SessionLayer = "mouth" | "brain" | "hand";

export type SemanticSessionState =
  | "planned"
  | "active"
  | "waiting_human"
  | "under_review"
  | "changes_req"
  | "verified"
  | "archived"
  | "abandoned";

export type PhysicalSessionState =
  | "cold"
  | "spawning"
  | "running"
  | "idle"
  | "hibernated"
  | "crashed"
  | "restoring"
  | "closed";

export interface SessionRecord {
  id: string;
  workdirId: string;
  runId: string | null;
  parentSessionId: string | null;
  role: AgentRole;
  layer: SessionLayer;
  workdirPath: string;
  ompSessionPath: string;
  semanticState: SemanticSessionState;
  physicalState: PhysicalSessionState;
  title: string;
  summary: string | null;
  tokenIn: number;
  tokenOut: number;
  costUsd: number;
  lastActiveAt: number;
  createdAt: number;
}

export type RoomKind = "human" | "brain_to_brain" | "automation";

export type RoomSenderKind = "human" | "session" | "trigger" | "system";

export interface RoomParticipant {
  kind: "human" | "session";
  id: string;
  workdirSlug?: string;
  role?: AgentRole;
  peerId?: string;
}

export interface Room {
  id: string;
  name: string;
  kind: RoomKind;
  ownerWorkdirId: string;
  participants: RoomParticipant[];
  maxHops: number;
  archivedAt: number | null;
  createdAt: number;
}

export interface RoomEnvelope {
  id: string;
  roomId: string;
  seq: number;
  senderKind: RoomSenderKind;
  senderId: string;
  mentions: string[];
  body: string;
  structuredPayload?: Record<string, unknown>;
  hopCount: number;
  createdAt: number;
}

export type TriggerKind =
  | "cron"
  | "fswatch"
  | "git"
  | "webhook"
  | "room.archived";

export interface TriggerSpec {
  id: string;
  workdirId: string;
  name: string;
  kind: TriggerKind;
  enabled: boolean;
  config: Record<string, unknown>;
  targetRoomMode: "existing" | "fresh";
  targetRoomId?: string;
  boundRole: "chat" | "director";
}

export interface TriggerEvent {
  triggerId: string;
  triggerKind: TriggerKind;
  workdirId: string;
  firedAt: number;
  dedupeKey: string;
  payload: Record<string, unknown>;
}

export type ApprovalMode =
  | "always-ask"
  | "always-ask-cached"
  | "write"
  | "yolo";

export interface HarnessProfile {
  role: AgentRole;
  layer: SessionLayer;
  defaultModel: string;
  thinkingLevel?: string;
  mode: "rpc" | "rpc-ui";
  noUi: boolean;
  noTools?: boolean;
  tools: string[];
  approvalMode?: ApprovalMode;
  worktreeClone: false;
  tokenBudget: "unlimited" | number;
}
