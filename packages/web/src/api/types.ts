import type {
  ActivityDigest,
  AgentRole,
  ArchiveEntryRecord,
  ArtifactRecord,
  AutonomyPolicy,
  CaseLawRecord,
  DecisionKind,
  DecisionStatus,
  HumanInterventionRecord,
  KernelEvent,
  LoadedPlaybook,
  PanelSessionEntry,
  PendingApproval,
  PendingDecisionRecord,
  PhysicalSessionState,
  PlanRecord,
  PlanSpec,
  PlanStatus,
  PlaybookDefinition,
  PlaybookScope,
  Room,
  RoomEnvelope,
  RoomKind,
  RoomMessageType,
  RoomParticipant,
  RunManifest,
  RunRecord,
  SemanticSessionState,
  SessionRecord,
  TodoItem,
  TriggerEvent,
  TriggerKind,
  TriggerSpec,
  Workdir,
} from "@tailagent/kernel";

export type {
  ActivityDigest,
  AgentRole,
  ArchiveEntryRecord,
  ArtifactRecord,
  AutonomyPolicy,
  CaseLawRecord,
  DecisionKind,
  DecisionStatus,
  HumanInterventionRecord,
  KernelEvent,
  LoadedPlaybook,
  PanelSessionEntry,
  PendingApproval,
  PendingDecisionRecord,
  PhysicalSessionState,
  PlanRecord,
  PlanSpec,
  PlanStatus,
  PlaybookDefinition,
  PlaybookScope,
  Room,
  RoomEnvelope,
  RoomKind,
  RoomMessageType,
  RoomParticipant,
  RunManifest,
  RunRecord,
  SemanticSessionState,
  SessionRecord,
  TodoItem,
  TriggerEvent,
  TriggerKind,
  TriggerSpec,
  Workdir,
};

export interface WorkspaceListItem extends Workdir {
  roomsCount: number;
  sessionsCount: number;
}

export interface PlanWithWorkspace extends PlanRecord {
  workspaceSlug: string;
}

export interface ArchiveEntryWithWorkspace extends ArchiveEntryRecord {
  workspaceSlug: string;
}

export interface PanelTotals {
  sessions: number;
  running: number;
  costUsd: number;
  tokenIn: number;
  tokenOut: number;
}

export interface PanelResponse {
  sessions: PanelSessionEntry[];
  pendingApprovals: PendingApproval[];
  awaitingPlans: PlanWithWorkspace[];
  totals: PanelTotals;
}

export interface SessionDetailResponse {
  workspaceSlug: string;
  session: SessionRecord;
  interventions: HumanInterventionRecord[];
  pendingApprovals: PendingApproval[];
}

export interface SessionJsonlMessage {
  type?: string;
  id?: string;
  timestamp?: string | number;
  role?: string;
  content?: unknown;
  message?: {
    role?: string;
    content?: unknown;
    model?: string;
    provider?: string;
    timestamp?: number;
  };
  [key: string]: unknown;
}

export type SettingsTab = "workspaces" | "playbooks" | "automations" | "archive";
