export type PlaneKind =
  | "workspace_truth"
  | "execution_runtime"
  | "headless_core"
  | "ui_shell";

export type WorkdirKind = "home" | "project";

export interface WorkdirLayout {
  rootPath: string;
  tailagentDir: string;
  configDir: string;
  stateDir: string;
  workspaceConfigPath: string;
  harnessesDir: string;
  securityOverlayPath: string;
  automationsDir: string;
  playbooksDir: string;
  caselawDir: string;
  workspaceDbPath: string;
  procDir: string;
  procSessionsDir: string;
  procApprovalsPendingDir: string;
  procLocksPath: string;
  runsDir: string;
  worktreesDir: string;
  chatDir: string;
}

export interface WorkspaceConfigFile {
  id: string;
  slug: string;
  name: string;
  kind: WorkdirKind;
  repoPath: string | null;
  defaultBranch: string | null;
  concurrencyCap: number;
  modelOverrides?: Partial<Record<AgentRole, string>>;
  createdAt: number;
}

export interface Workdir {
  id: string;
  slug: string;
  name: string;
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

export interface TodoItem {
  id?: string;
  content: string;
  status: "pending" | "in_progress" | "completed" | "cancelled" | string;
}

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
  todos: TodoItem[];
  summary: string | null;
  tokenIn: number;
  tokenOut: number;
  costUsd: number;
  lastActiveAt: number;
  createdAt: number;
}

export type WorktreeStatus = "active" | "merged" | "pending_gc" | "deleted";

export interface WorktreeRecord {
  id: string;
  workdirId: string;
  runId: string;
  path: string;
  branch: string;
  baseCommit: string;
  activeWriterSessionId: string | null;
  status: WorktreeStatus;
  createdAt: number;
}

export interface PlanSpec {
  goal: string;
  nonGoals: string[];
  assumptions: string[];
  affectedFiles: string[];
  steps: string[];
  acceptanceCriteria: string[];
  risks: string[];
  estimatedComplexity: "trivial" | "small" | "medium" | "large" | string;
}

export type PlanStatus =
  | "draft"
  | "awaiting_confirm"
  | "approved"
  | "superseded"
  | "rejected";

export interface PlanRecord {
  id: string;
  runId: string;
  workdirId: string;
  plannerSessionId: string;
  specMd: string;
  plan: PlanSpec;
  planHash: string;
  status: PlanStatus;
  approvedBy: string | null;
  approvedAt: number | null;
  revisionNote: string | null;
  createdAt: number;
}

export type ArtifactKind =
  | "intent"
  | "plan"
  | "research"
  | "diff"
  | "delivery"
  | "review"
  | "verify"
  | "report"
  | "media"
  | "media_video"
  | "media_manifest"
  | "log";

export interface ArtifactRecord {
  id: string;
  runId: string;
  sessionId: string;
  kind: ArtifactKind;
  uri: string;
  filePath: string;
  digestSha256: string;
  summary: string;
  createdAt: number;
}

export type HumanInterventionKind =
  | "approval"
  | "plan_confirm"
  | "ask_form"
  | "direct_steer"
  | "abort";

export interface HumanInterventionRecord {
  id: string;
  sessionId: string;
  kind: HumanInterventionKind;
  payload: Record<string, unknown>;
  decision: Record<string, unknown> | null;
  actor: string;
  createdAt: number;
  resolvedAt: number | null;
  consumedByDirectorAt: number | null;
}

export type ArchiveOutcome = "merged" | "delivered" | "abandoned" | "failed";

export interface ArchiveEntryRecord {
  id: string;
  workdirId: string;
  runId: string;
  outcome: ArchiveOutcome;
  title: string;
  summary: string;
  decisions: string[];
  artifactUris: string[];
  archivedAt: number;
}

export interface CaseLawRecord {
  id: string;
  workdirId: string;
  playbookId: string | null;
  patternTitle: string;
  symptom: string;
  ruleMd: string;
  hits: number;
  ttsrExported: boolean;
  updatedAt: number;
}

export interface AutonomyPolicy {
  autoApprove: string[];
  mustPause: string[];
  maxFixRounds: number;
}

export type PlaybookScope = "home" | "workspace";

export interface PlaybookDefinition {
  id: string;
  title: string;
  description: string;
  scope: PlaybookScope;
  workspaceSlug: string;
  filePath: string;
  triggers: string[];
  uses: string[];
  participants: string[];
  artifactContract: string;
  autonomyPolicy: AutonomyPolicy;
  bodyMd: string;
}

export interface LoadedPlaybook {
  playbook: PlaybookDefinition;
  composedStepsMd: string;
  effectiveAutonomyPolicy: AutonomyPolicy;
  resolvedUses: string[];
  matchedCaseLaw: CaseLawRecord[];
}

export type DecisionKind =
  | "plan_confirm"
  | "merge_to_main"
  | "git_push"
  | "deploy"
  | "delete_data"
  | "external_action"
  | "retry_exhausted"
  | "product_choice";

export type DecisionStatus = "open" | "resolved" | "dismissed";

export interface PendingDecisionRecord {
  id: string;
  workspaceSlug: string;
  runId: string | null;
  roomId: string | null;
  playbookId: string | null;
  kind: DecisionKind;
  title: string;
  summary: string;
  pick: string | null;
  evidence: string[];
  risk: string | null;
  options: string[];
  status: DecisionStatus;
  chosenOption: string | null;
  resolutionNote: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface ParkedDecisionResult {
  ok: true;
  parked: true;
  status: "parked_for_human";
  decisionId: string;
  decision: PendingDecisionRecord;
}

export type RunStatus =
  | "open"
  | "planning"
  | "awaiting_plan_confirm"
  | "implementing"
  | "reviewing"
  | "verifying"
  | "merged"
  | "delivered"
  | "failed"
  | "abandoned";

export interface RunRecord {
  id: string;
  workdirId: string;
  title: string;
  intent: string;
  status: RunStatus;
  chatRoomId: string | null;
  playbookId?: string | null;
  autonomyPolicy?: AutonomyPolicy | null;
  fixRounds?: number;
  activePlanId: string | null;
  activePlanHash: string | null;
  worktreeId: string | null;
  coderSessionId: string | null;
  reviewerSessionId: string | null;
  verifierSessionId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface RunManifest {
  run: RunRecord;
  workspaceSlug: string;
  plan: PlanRecord | null;
  worktree: WorktreeRecord | null;
  sessions: SessionRecord[];
  artifacts: ArtifactRecord[];
}

export type RoomKind = "human" | "brain_to_brain" | "automation";

export type RoomSenderKind = "human" | "session" | "trigger" | "system";

export type RoomMessageType =
  | "chat"
  | "intent"
  | "trigger_event"
  | "request"
  | "question"
  | "artifact_ref"
  | "verdict"
  | "decision";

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
  messageType: RoomMessageType;
  mentions: string[];
  body: string;
  replyTo?: string | null;
  structuredPayload?: Record<string, unknown>;
  hopCount: number;
  createdAt: number;
}

export type TriggerKind =
  | "manual"
  | "slash"
  | "interval"
  | "cron"
  | "fs.changed"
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
  playbookId?: string;
  maxHops: number;
}

export interface TriggerEvent {
  triggerId: string;
  triggerName: string;
  triggerKind: TriggerKind;
  workdirId: string;
  workspaceSlug?: string;
  playbookId?: string;
  correlationId: string;
  hopCount: number;
  firedAt: number;
  dedupeKey: string;
  payload: Record<string, unknown>;
}

export interface TriggerRunRecord {
  id: string;
  triggerId: string;
  triggerKind: TriggerKind;
  dedupeKey: string;
  correlationId: string;
  hopCount: number;
  roomId: string | null;
  roomMessageId: string | null;
  payload: Record<string, unknown>;
  status: "fired" | "blocked_max_hops" | "deduped";
  firedAt: number;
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
  idleTtlMs: number;
}

export interface PendingApproval {
  id: string;
  sessionId: string;
  workdirId: string;
  workspaceSlug: string;
  runId: string | null;
  rpcRequestId: string;
  method: string;
  title: string;
  message?: string;
  options: string[];
  toolCallId?: string;
  approval: boolean;
  createdAt: number;
}

export interface ApprovalDecision {
  value?: string;
  cancelled?: boolean;
  actor?: string;
}

export interface ReviewFinding {
  file: string;
  line?: number;
  severity?: "blocking" | "non_blocking" | string;
  description: string;
  failureMode?: string;
}

export interface ReviewVerdict {
  verdict: "pass" | "request_changes";
  blockingFindings: Array<string | ReviewFinding>;
  nonBlockingNotes: Array<string | ReviewFinding>;
}

export interface VerifyCheck {
  criterion: string;
  command: string;
  exitCode: number;
  evidenceSummary: string;
  passed: boolean;
}

export interface VerifyVerdict {
  verdict: "pass" | "fail";
  checks: VerifyCheck[];
}

export interface DeliveryReport {
  summary: string;
  commits: string[];
  changedFiles: string[];
  checksRun: string[];
  artifactUris: string[];
  openRisks: string[];
}

export interface MediaDeliveryReport {
  summary: string;
  artifactUris: string[];
  primaryVideoUri?: string;
  slideCount?: number;
  verifiedHold?: boolean;
  fallbackReason?: string;
}

export interface ActivityDigestRun {
  runId: string;
  workspaceSlug: string;
  title: string;
  status: RunStatus;
  playbookId: string | null;
  commits: string[];
  changedFiles: string[];
  reviewVerdict: string | null;
  blockingIssuesFixed: number;
  verifyVerdict: string | null;
  artifacts: Array<{
    id: string;
    path: string;
    uri: string;
    kind: ArtifactKind;
  }>;
  updatedAt: string;
}

export interface ActivityDigest {
  windowStart: string;
  windowEnd: string;
  scope: "fleet" | "workspace";
  workspaces: string[];
  runs: ActivityDigestRun[];
  pendingDecisions: Array<{
    id: string;
    workspaceSlug: string;
    runId: string | null;
    kind: DecisionKind;
    title: string;
    summary: string;
    pick: string | null;
    evidence: string[];
    risk: string | null;
    options: string[];
    createdAt: string;
  }>;
  totals: {
    completedRuns: number;
    failedRuns: number;
    activeRuns: number;
    openDecisions: number;
    artifactsCount: number;
  };
}

export interface PanelSessionEntry {
  sessionId: string;
  role: AgentRole;
  layer: SessionLayer;
  workspaceId: string;
  workspaceSlug: string;
  workdirPath: string;
  runId: string | null;
  parentSessionId: string | null;
  title: string;
  semanticState: SemanticSessionState;
  physicalState: PhysicalSessionState;
  todos: TodoItem[];
  todoCompleted: number;
  todoTotal: number;
  pendingApprovalCount: number;
  tokenIn: number;
  tokenOut: number;
  costUsd: number;
  lastActiveAt: number;
}

export type KernelEvent =
  | { type: "delta"; sessionId: string; workspaceSlug: string; delta: string; timestamp: number }
  | { type: "todo_updated"; sessionId: string; workspaceSlug: string; todos: TodoItem[]; timestamp: number }
  | { type: "extension_ui_request"; approval: PendingApproval; timestamp: number }
  | {
      type: "session_state";
      sessionId: string;
      workspaceSlug: string;
      semanticState: SemanticSessionState;
      physicalState: PhysicalSessionState;
      timestamp: number;
    }
  | {
      type: "usage";
      sessionId: string;
      workspaceSlug: string;
      tokenIn: number;
      tokenOut: number;
      costUsd: number;
      timestamp: number;
    }
  | { type: "room_message"; roomId: string; roomKind: RoomKind; envelope: RoomEnvelope; timestamp: number }
  | { type: "room_archived"; roomId: string; roomKind: RoomKind; ownerWorkdirId: string; correlationId?: string; hopCount?: number; timestamp: number }
  | { type: "approval_pending"; approval: PendingApproval; timestamp: number }
  | { type: "approval_resolved"; approvalId: string; sessionId: string; decision: ApprovalDecision; timestamp: number }
  | { type: "plan_awaiting_confirm"; plan: PlanRecord; workspaceSlug: string; timestamp: number }
  | { type: "plan_confirmed"; plan: PlanRecord; workspaceSlug: string; decision: "approve" | "revise" | "reject"; timestamp: number }
  | { type: "run_updated"; run: RunRecord; workspaceSlug: string; timestamp: number }
  | { type: "trigger_fired"; trigger: TriggerSpec; event: TriggerEvent; roomId: string; messageId: string; timestamp: number }
  | { type: "decision.created"; decision: PendingDecisionRecord; timestamp: number }
  | { type: "decision.resolved"; decision: PendingDecisionRecord; timestamp: number }
  | { type: "workspace_mounted"; workspace: Workdir; timestamp: number }
  | { type: "workspace_unmounted"; slug: string; timestamp: number };
