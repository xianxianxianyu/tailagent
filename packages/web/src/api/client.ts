import type {
  ActivityDigest,
  ArchiveEntryWithWorkspace,
  ArtifactRecord,
  DecisionStatus,
  LoadedPlaybook,
  PanelResponse,
  PendingApproval,
  PendingDecisionRecord,
  PlanRecord,
  PlanWithWorkspace,
  PlaybookDefinition,
  Room,
  RoomEnvelope,
  RoomKind,
  RoomParticipant,
  RunManifest,
  SessionDetailResponse,
  SessionJsonlMessage,
  TriggerKind,
  TriggerSpec,
  Workdir,
  WorkspaceListItem,
} from "./types.ts";

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (init?.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  const res = await fetch(url, {
    ...init,
    headers: {
      ...headers,
      ...(init?.headers as Record<string, string> | undefined),
    },
  });
  let payload: unknown = null;
  const text = await res.text();
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { error: text };
    }
  }
  if (!res.ok) {
    const rec = (payload ?? {}) as { error?: string; code?: string };
    throw new ApiError(rec.error ?? `HTTP ${res.status}`, res.status, rec.code);
  }
  return payload as T;
}

export const api = {
  getWorkspaces(): Promise<{ workspaces: WorkspaceListItem[] }> {
    return requestJson("/api/workspaces");
  },

  mountWorkspace(input: {
    repoPath: string;
    slug?: string;
    name?: string;
  }): Promise<{ workspace: Workdir }> {
    return requestJson("/api/workspaces", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  unmountWorkspace(slug: string): Promise<{ unmounted: string }> {
    return requestJson(`/api/workspaces/${encodeURIComponent(slug)}`, {
      method: "DELETE",
    });
  },

  getRooms(): Promise<{ rooms: Room[] }> {
    return requestJson("/api/rooms");
  },

  createRoom(input: {
    name: string;
    kind: RoomKind;
    ownerWorkspaceSlug?: string;
    participants: RoomParticipant[];
    maxHops?: number;
  }): Promise<{ room: Room }> {
    return requestJson("/api/rooms", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  getRoomMessages(
    roomId: string,
    limit = 100,
  ): Promise<{ roomId: string; messages: RoomEnvelope[] }> {
    return requestJson(
      `/api/rooms/${encodeURIComponent(roomId)}/messages?limit=${limit}`,
    );
  },

  postRoomMessage(
    roomId: string,
    input: { body: string; mentions?: string[] },
  ): Promise<{
    message: RoomEnvelope;
    wokenSessionIds: string[];
    blockedByMaxHops: boolean;
  }> {
    return requestJson(`/api/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: "POST",
      body: JSON.stringify({
        senderKind: "human",
        senderId: "human",
        body: input.body,
        ...(input.mentions ? { mentions: input.mentions } : {}),
      }),
    });
  },

  archiveRoom(roomId: string): Promise<{ room: Room }> {
    return requestJson(`/api/rooms/${encodeURIComponent(roomId)}/archive`, {
      method: "POST",
      body: JSON.stringify({}),
    });
  },

  getPanel(): Promise<PanelResponse> {
    return requestJson("/api/panel");
  },

  getSessionDetail(sessionId: string): Promise<SessionDetailResponse> {
    return requestJson(`/api/sessions/${encodeURIComponent(sessionId)}`);
  },

  getSessionMessages(
    sessionId: string,
    limit = 100,
  ): Promise<{ sessionId: string; messages: SessionJsonlMessage[] }> {
    return requestJson(
      `/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=${limit}`,
    );
  },

  steerSession(
    sessionId: string,
    message: string,
  ): Promise<{ sessionId: string; delivered: boolean }> {
    return requestJson(`/api/sessions/${encodeURIComponent(sessionId)}/steer`, {
      method: "POST",
      body: JSON.stringify({ message, actor: "human" }),
    });
  },

  btwSession(
    sessionId: string,
    question: string,
  ): Promise<{ sessionId: string; answer: string; deltas: string[]; status: string }> {
    return requestJson(`/api/sessions/${encodeURIComponent(sessionId)}/btw`, {
      method: "POST",
      body: JSON.stringify({ question }),
    });
  },

  abortSession(
    sessionId: string,
  ): Promise<{ sessionId: string; aborted: boolean }> {
    return requestJson(`/api/sessions/${encodeURIComponent(sessionId)}/abort`, {
      method: "POST",
      body: JSON.stringify({ actor: "human" }),
    });
  },

  hibernateSession(
    sessionId: string,
    force = false,
  ): Promise<{ sessionId: string; hibernated: boolean }> {
    return requestJson(`/api/sessions/${encodeURIComponent(sessionId)}/hibernate`, {
      method: "POST",
      body: JSON.stringify({ force }),
    });
  },

  resolveApproval(
    approvalId: string,
    input: { value?: string; cancelled?: boolean },
  ): Promise<{ resolved: true; approval: PendingApproval }> {
    return requestJson(
      `/api/approvals/${encodeURIComponent(approvalId)}/resolve`,
      {
        method: "POST",
        body: JSON.stringify({ ...input, actor: "human" }),
      },
    );
  },

  getPlans(): Promise<{ plans: PlanWithWorkspace[] }> {
    return requestJson("/api/plans");
  },

  confirmPlan(
    planId: string,
    input: {
      decision: "approve" | "revise" | "reject";
      planHash?: string;
      note?: string;
    },
  ): Promise<{ plan: PlanRecord }> {
    return requestJson(`/api/plans/${encodeURIComponent(planId)}/confirm`, {
      method: "POST",
      body: JSON.stringify({ ...input, actor: "human", wakeDirector: true }),
    });
  },

  getRunManifest(runId: string): Promise<{ manifest: RunManifest }> {
    return requestJson(`/api/runs/${encodeURIComponent(runId)}/manifest`);
  },

  getArtifact(
    artifactId: string,
  ): Promise<{ artifact: ArtifactRecord; content: string }> {
    return requestJson(`/api/artifacts/${encodeURIComponent(artifactId)}`);
  },

  searchArchive(
    query: string,
    limit = 30,
  ): Promise<{ query: string; results: ArchiveEntryWithWorkspace[] }> {
    return requestJson(
      `/api/archive/search?q=${encodeURIComponent(query)}&limit=${limit}`,
    );
  },

  getAutomations(): Promise<{ automations: TriggerSpec[] }> {
    return requestJson("/api/automations");
  },

  createAutomation(input: {
    name: string;
    kind: TriggerKind;
    workspaceSlug?: string;
    targetRoomMode?: "existing" | "fresh";
    targetRoomId?: string;
    boundRole?: "chat" | "director";
    config?: Record<string, unknown>;
  }): Promise<{ automation: TriggerSpec }> {
    return requestJson("/api/automations", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  fireAutomation(
    triggerId: string,
    payload: Record<string, unknown> = {},
  ): Promise<{
    status: "fired" | "blocked_max_hops" | "deduped";
    trigger: TriggerSpec;
    roomId: string | null;
    messageId: string | null;
  }> {
    return requestJson(
      `/api/automations/${encodeURIComponent(triggerId)}/fire`,
      {
        method: "POST",
        body: JSON.stringify({
          payload,
          dedupeKey: `manual_${triggerId}_${Date.now()}`,
        }),
      },
    );
  },

  getPlaybooks(workspace?: string): Promise<{ playbooks: PlaybookDefinition[] }> {
    const qs = workspace ? `?workspace=${encodeURIComponent(workspace)}` : "";
    return requestJson(`/api/playbooks${qs}`);
  },

  getPlaybook(id: string, workspace?: string): Promise<LoadedPlaybook> {
    const qs = workspace ? `?workspace=${encodeURIComponent(workspace)}` : "";
    return requestJson(`/api/playbooks/${encodeURIComponent(id)}${qs}`);
  },

  getDecisions(filter?: {
    status?: DecisionStatus | "all";
    workspace?: string;
    runId?: string;
  }): Promise<{ decisions: PendingDecisionRecord[] }> {
    const params = new URLSearchParams();
    if (filter?.status) params.set("status", filter.status);
    if (filter?.workspace) params.set("workspace", filter.workspace);
    if (filter?.runId) params.set("runId", filter.runId);
    const qs = params.toString() ? `?${params.toString()}` : "";
    return requestJson(`/api/decisions${qs}`);
  },

  resolveDecision(
    decisionId: string,
    input: {
      option: string;
      note?: string;
      status?: "resolved" | "dismissed";
      workspaceSlug?: string;
    },
  ): Promise<{ resolved: true; decision: PendingDecisionRecord }> {
    return requestJson(
      `/api/decisions/${encodeURIComponent(decisionId)}/resolve`,
      {
        method: "POST",
        body: JSON.stringify({ ...input, actor: "human" }),
      },
    );
  },

  getActivity(params?: {
    since?: string;
    scope?: "fleet" | "workspace";
    workspace?: string;
  }): Promise<ActivityDigest> {
    const qs = new URLSearchParams();
    if (params?.since) qs.set("since", params.since);
    if (params?.scope) qs.set("scope", params.scope);
    if (params?.workspace) qs.set("workspace", params.workspace);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson(`/api/activity${suffix}`);
  },
};
