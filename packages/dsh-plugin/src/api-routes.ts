import type { Context } from '@deepseek-ai/cordis';
import '@deepseek-ai/dsh-client-connection';
import {
  isAgentToolApprovalDecision,
  isApprovalId,
  isAuditId,
  isGuestAgentPolicy,
  isInviteId,
  isKnockId,
  isMemberId,
  isMergeStrategy,
  isNodePermissionPreset,
  isPeerId,
  isProjectId,
  isRecord,
  isRoomId,
  isTaskId,
  isTaskMode,
  isTaskPlanStepStatus,
  isWorkspaceId,
  TailAgentError,
  type NodeAgentSettings,
  type PeerId,
  type TailAgentNode,
  type TaskId,
} from '@tailagent/core';
import {
  TAILAGENT_EVENTS_PATH,
  TAILAGENT_RPC_PATH,
  type TailAgentRpcAction,
  type TailAgentRpcEnvelope,
} from './shared/api.ts';

function jsonEnvelope<T>(status: number, body: TailAgentRpcEnvelope<T>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function parsePeerIds(raw: unknown): PeerId[] {
  if (!Array.isArray(raw)) return [];
  const result: PeerId[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !isPeerId(item)) {
      throw new TailAgentError('INVALID_PEER_ID', `Invalid peerId: ${String(item)}`, 400);
    }
    result.push(item);
  }
  return result;
}

async function dispatchRpc(node: TailAgentNode, action: TailAgentRpcAction, payload: unknown): Promise<unknown> {
  const input = isRecord(payload) ? payload : {};

  switch (action) {
    case 'state':
      return node.getState();

    case 'refreshDiscovery':
      return { discovered: await node.refreshDiscovery() };

    case 'createPairCode': {
      const ttlSeconds = typeof input.ttlSeconds === 'number' && Number.isFinite(input.ttlSeconds)
        ? Math.max(5, Math.min(300, input.ttlSeconds))
        : undefined;
      return node.createPairingCode(ttlSeconds !== undefined ? ttlSeconds * 1000 : undefined);
    }

    case 'matchLan': {
      if (typeof input.endpoint !== 'string' || typeof input.code !== 'string') {
        throw new TailAgentError('INVALID_REQUEST', 'endpoint and 6-digit code are required', 400);
      }
      return node.matchLan({ endpoint: input.endpoint, code: input.code });
    }

    case 'matchTailnet': {
      if (typeof input.endpoint !== 'string') {
        throw new TailAgentError('INVALID_REQUEST', 'endpoint is required', 400);
      }
      const explicitApproval = typeof input.explicitApproval === 'boolean' ? input.explicitApproval : true;
      return node.matchTailnet({ endpoint: input.endpoint, explicitApproval });
    }

    case 'approveMatch': {
      if (!isPeerId(input.peerId)) {
        throw new TailAgentError('INVALID_REQUEST', 'Valid peerId is required', 400);
      }
      return node.approvePendingMatch(input.peerId);
    }

    case 'dismatch': {
      if (!isPeerId(input.peerId)) {
        throw new TailAgentError('INVALID_REQUEST', 'Valid peerId is required', 400);
      }
      const reason = typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim() : 'ui-dismatch';
      node.dismatchPeer(input.peerId, reason);
      return { ok: true as const, peerId: input.peerId };
    }

    case 'createRoom': {
      if (typeof input.name !== 'string') {
        throw new TailAgentError('INVALID_REQUEST', 'Room name is required', 400);
      }
      const peerIds = parsePeerIds(input.peerIds);
      const maxHops = typeof input.maxHops === 'number' && Number.isFinite(input.maxHops) ? input.maxHops : undefined;
      const room = node.createRoom({
        name: input.name,
        peerIds,
        ...(maxHops !== undefined ? { maxHops } : {}),
      });
      if (Array.isArray(input.workspaceIds)) {
        for (const wsId of input.workspaceIds) {
          if (typeof wsId !== 'string' || !isWorkspaceId(wsId)) {
            throw new TailAgentError('INVALID_WORKSPACE_ID', `Invalid workspaceId: ${String(wsId)}`, 400);
          }
          await node.bindWorkspaceToRoom({ roomId: room.roomId, workspaceId: wsId });
        }
      }
      if (Array.isArray(input.workspacePaths)) {
        for (const wsPath of input.workspacePaths) {
          if (typeof wsPath === 'string' && wsPath.trim()) {
            await node.bindWorkspaceToRoom({ roomId: room.roomId, path: wsPath.trim() });
          }
        }
      }
      return room;
    }

    case 'inviteRoomPeers': {
      if (!isRoomId(input.roomId)) {
        throw new TailAgentError('INVALID_ROOM_ID', `Invalid roomId: ${String(input.roomId)}`, 400);
      }
      const peerIds = parsePeerIds(input.peerIds);
      return node.invitePeersToRoom(input.roomId, peerIds);
    }

    case 'roomMessages': {
      if (!isRoomId(input.roomId)) {
        throw new TailAgentError('INVALID_ROOM_ID', `Invalid roomId: ${String(input.roomId)}`, 400);
      }
      const afterSeq = typeof input.afterSeq === 'number' && Number.isFinite(input.afterSeq) && input.afterSeq >= 0
        ? input.afterSeq
        : 0;
      const limit = typeof input.limit === 'number' && Number.isFinite(input.limit) && input.limit > 0
        ? Math.min(1000, Math.floor(input.limit))
        : 200;
      return node.getRoomMessages(input.roomId, { afterSeq, limit });
    }

    case 'sendMessage': {
      if (!isRoomId(input.roomId)) {
        throw new TailAgentError('INVALID_ROOM_ID', `Invalid roomId: ${String(input.roomId)}`, 400);
      }
      if (typeof input.content !== 'string') {
        throw new TailAgentError('INVALID_REQUEST', 'content is required', 400);
      }
      return node.sendHumanMessage(input.roomId, input.content);
    }

    case 'updateProfile': {
      if (typeof input.displayName !== 'string' || typeof input.agentHandle !== 'string') {
        throw new TailAgentError('INVALID_REQUEST', 'displayName and agentHandle are required', 400);
      }
      return node.updateSelfProfile({
        displayName: input.displayName,
        agentHandle: input.agentHandle,
      });
    }

    case 'createRoomInvite': {
      if (!isRoomId(input.roomId)) {
        throw new TailAgentError('INVALID_ROOM_ID', `Invalid roomId: ${String(input.roomId)}`, 400);
      }
      const ttlSeconds = typeof input.ttlSeconds === 'number' && Number.isFinite(input.ttlSeconds)
        ? Math.max(5, Math.min(3600, Math.floor(input.ttlSeconds)))
        : undefined;
      const maxGuests = typeof input.maxGuests === 'number' && Number.isInteger(input.maxGuests)
        ? Math.max(1, Math.min(10, input.maxGuests))
        : undefined;
      const historyBackfill = typeof input.historyBackfill === 'number' && Number.isInteger(input.historyBackfill)
        ? Math.max(0, Math.min(200, input.historyBackfill))
        : undefined;
      const guestAgentPolicy = input.guestAgentPolicy !== undefined
        ? (isGuestAgentPolicy(input.guestAgentPolicy)
            ? input.guestAgentPolicy
            : (() => { throw new TailAgentError('INVALID_POLICY', 'Invalid guestAgentPolicy', 400); })())
        : undefined;
      return node.createRoomInvite({
        roomId: input.roomId,
        ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
        ...(maxGuests !== undefined ? { maxGuests } : {}),
        ...(typeof input.roomAlias === 'string' && input.roomAlias.trim() ? { roomAlias: input.roomAlias } : {}),
        ...(typeof input.hostAlias === 'string' && input.hostAlias.trim() ? { hostAlias: input.hostAlias } : {}),
        ...(historyBackfill !== undefined ? { historyBackfill } : {}),
        ...(guestAgentPolicy !== undefined ? { guestAgentPolicy } : {}),
        ...(typeof input.requireKnock === 'boolean' ? { requireKnock: input.requireKnock } : {}),
      });
    }

    case 'revokeRoomInvite': {
      if (!isInviteId(input.inviteId)) {
        throw new TailAgentError('INVALID_INVITE_ID', `Invalid inviteId: ${String(input.inviteId)}`, 400);
      }
      return node.revokeRoomInvite(input.inviteId);
    }

    case 'refreshLanInvites':
      return { invites: await node.refreshLanInvites() };

    case 'joinLanRoom': {
      if (typeof input.target !== 'string') {
        throw new TailAgentError('INVALID_REQUEST', 'target code or ta:// link is required', 400);
      }
      if (input.inviteId !== undefined && !isInviteId(input.inviteId)) {
        throw new TailAgentError('INVALID_INVITE_ID', `Invalid inviteId: ${String(input.inviteId)}`, 400);
      }
      return node.joinLanRoom({
        target: input.target,
        ...(typeof input.guestAlias === 'string' && input.guestAlias.trim() ? { guestAlias: input.guestAlias } : {}),
        ...(input.inviteId !== undefined ? { inviteId: input.inviteId } : {}),
      });
    }

    case 'approveRoomKnock': {
      if (!isKnockId(input.knockId)) {
        throw new TailAgentError('INVALID_KNOCK_ID', `Invalid knockId: ${String(input.knockId)}`, 400);
      }
      return node.approveRoomKnock(input.knockId);
    }

    case 'rejectRoomKnock': {
      if (!isKnockId(input.knockId)) {
        throw new TailAgentError('INVALID_KNOCK_ID', `Invalid knockId: ${String(input.knockId)}`, 400);
      }
      return node.rejectRoomKnock(input.knockId);
    }

    case 'setRoomGuestAgentPolicy': {
      if (!isRoomId(input.roomId)) {
        throw new TailAgentError('INVALID_ROOM_ID', `Invalid roomId: ${String(input.roomId)}`, 400);
      }
      if (!isGuestAgentPolicy(input.policy)) {
        throw new TailAgentError('INVALID_POLICY', 'Valid guestAgentPolicy is required', 400);
      }
      return node.setRoomGuestAgentPolicy(input.roomId, input.policy);
    }

    case 'approveAgentWake': {
      if (!isApprovalId(input.approvalId)) {
        throw new TailAgentError('INVALID_APPROVAL_ID', `Invalid approvalId: ${String(input.approvalId)}`, 400);
      }
      return node.approveAgentWake(input.approvalId);
    }

    case 'denyAgentWake': {
      if (!isApprovalId(input.approvalId)) {
        throw new TailAgentError('INVALID_APPROVAL_ID', `Invalid approvalId: ${String(input.approvalId)}`, 400);
      }
      return node.denyAgentWake(input.approvalId);
    }

    case 'kickRoomGuest': {
      if (!isRoomId(input.roomId)) {
        throw new TailAgentError('INVALID_ROOM_ID', `Invalid roomId: ${String(input.roomId)}`, 400);
      }
      if (!isPeerId(input.peerId)) {
        throw new TailAgentError('INVALID_PEER_ID', `Invalid peerId: ${String(input.peerId)}`, 400);
      }
      const reason = typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim() : 'kicked';
      return node.kickRoomGuest(input.roomId, input.peerId, reason);
    }

    case 'promoteGuestToPeer': {
      if (!isRoomId(input.roomId)) {
        throw new TailAgentError('INVALID_ROOM_ID', `Invalid roomId: ${String(input.roomId)}`, 400);
      }
      if (!isPeerId(input.peerId)) {
        throw new TailAgentError('INVALID_PEER_ID', `Invalid peerId: ${String(input.peerId)}`, 400);
      }
      return node.promoteGuestToPeer(input.roomId, input.peerId);
    }

    case 'closeRoom': {
      if (!isRoomId(input.roomId)) {
        throw new TailAgentError('INVALID_ROOM_ID', `Invalid roomId: ${String(input.roomId)}`, 400);
      }
      const reason = typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim() : 'owner-closed';
      return node.closeRoom(input.roomId, reason);
    }

    case 'stopAgentTurn': {
      if (!isRoomId(input.roomId)) {
        throw new TailAgentError('INVALID_ROOM_ID', `Invalid roomId: ${String(input.roomId)}`, 400);
      }
      if (input.agentMemberId !== undefined && !isMemberId(input.agentMemberId)) {
        throw new TailAgentError('INVALID_MEMBER_ID', `Invalid agentMemberId: ${String(input.agentMemberId)}`, 400);
      }
      const res = await node.stopAgentTurn({
        roomId: input.roomId,
        ...(input.agentMemberId !== undefined ? { agentMemberId: input.agentMemberId } : {}),
      });
      return { ok: true as const, stopped: res.stopped };
    }

    case 'decideAgentToolApproval': {
      if (!isRoomId(input.roomId)) {
        throw new TailAgentError('INVALID_ROOM_ID', `Invalid roomId: ${String(input.roomId)}`, 400);
      }
      if (input.agentMemberId !== undefined && !isMemberId(input.agentMemberId)) {
        throw new TailAgentError('INVALID_MEMBER_ID', `Invalid agentMemberId: ${String(input.agentMemberId)}`, 400);
      }
      if (!isApprovalId(input.approvalId)) {
        throw new TailAgentError('INVALID_APPROVAL_ID', `Invalid approvalId: ${String(input.approvalId)}`, 400);
      }
      if (!isAgentToolApprovalDecision(input.decision)) {
        throw new TailAgentError('INVALID_DECISION', 'decision must be "allow" or "deny"', 400);
      }
      const res = await node.decideAgentToolApproval({
        roomId: input.roomId,
        ...(input.agentMemberId !== undefined ? { agentMemberId: input.agentMemberId } : {}),
        approvalId: input.approvalId,
        decision: input.decision,
      });
      return { ok: true as const, resolved: res.resolved, decision: res.decision };
    }

    case 'playbookList':
    case 'playbook.list': {
      const query = typeof input.query === 'string' ? input.query : undefined;
      const refresh = input.refresh === true;
      return node.listPlaybooks({
        ...(query !== undefined ? { query } : {}),
        refresh,
      });
    }

    case 'playbookGet':
    case 'playbook.get': {
      if (typeof input.name !== 'string' || !input.name.trim()) {
        throw new TailAgentError('INVALID_PLAYBOOK_NAME', 'Playbook name is required', 400);
      }
      return node.getPlaybook(input.name, { refresh: input.refresh === true });
    }

    case 'workspaceList': {
      if (input.roomId !== undefined) {
        if (!isRoomId(input.roomId)) {
          throw new TailAgentError('INVALID_ROOM_ID', `Invalid roomId: ${String(input.roomId)}`, 400);
        }
        return {
          projects: node.listProjects(),
          workspaces: node.listWorkspaces(),
          roomWorkspaces: node.listRoomWorkspaces(input.roomId),
        };
      }
      return {
        projects: node.listProjects(),
        workspaces: node.listWorkspaces(),
      };
    }

    case 'workspaceDiscover': {
      if (typeof input.path !== 'string' || !input.path.trim()) {
        throw new TailAgentError('INVALID_WORKSPACE_PATH', 'path is required', 400);
      }
      return node.registerProject({
        path: input.path,
        ...(typeof input.name === 'string' && input.name.trim() ? { name: input.name } : {}),
      });
    }

    case 'workspaceRefresh': {
      if (!isProjectId(input.projectId)) {
        throw new TailAgentError('INVALID_PROJECT_ID', `Invalid projectId: ${String(input.projectId)}`, 400);
      }
      return node.refreshProject(input.projectId);
    }

    case 'roomBindWorkspace': {
      if (!isRoomId(input.roomId)) {
        throw new TailAgentError('INVALID_ROOM_ID', `Invalid roomId: ${String(input.roomId)}`, 400);
      }
      if (input.workspaceId !== undefined && !isWorkspaceId(input.workspaceId)) {
        throw new TailAgentError('INVALID_WORKSPACE_ID', `Invalid workspaceId: ${String(input.workspaceId)}`, 400);
      }
      return node.bindWorkspaceToRoom({
        roomId: input.roomId,
        ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
        ...(typeof input.path === 'string' && input.path.trim() ? { path: input.path } : {}),
        ...(typeof input.isDefault === 'boolean' ? { isDefault: input.isDefault } : {}),
      });
    }

    case 'roomUnbindWorkspace': {
      if (!isRoomId(input.roomId)) {
        throw new TailAgentError('INVALID_ROOM_ID', `Invalid roomId: ${String(input.roomId)}`, 400);
      }
      if (!isWorkspaceId(input.workspaceId)) {
        throw new TailAgentError('INVALID_WORKSPACE_ID', `Invalid workspaceId: ${String(input.workspaceId)}`, 400);
      }
      return node.unbindWorkspaceFromRoom({
        roomId: input.roomId,
        workspaceId: input.workspaceId,
      });
    }

    case 'taskList': {
      if (input.roomId !== undefined) {
        if (!isRoomId(input.roomId)) {
          throw new TailAgentError('INVALID_ROOM_ID', `Invalid roomId: ${String(input.roomId)}`, 400);
        }
        return node.listRoomTasks(input.roomId);
      }
      return node.listAllTasks();
    }

    case 'taskDetail': {
      if (!isTaskId(input.taskId)) {
        throw new TailAgentError('INVALID_TASK_ID', `Invalid taskId: ${String(input.taskId)}`, 400);
      }
      return node.getTaskDetail(input.taskId);
    }

    case 'taskCreate': {
      if (!isRoomId(input.roomId)) {
        throw new TailAgentError('INVALID_ROOM_ID', `Invalid roomId: ${String(input.roomId)}`, 400);
      }
      if (typeof input.title !== 'string' || typeof input.playbookName !== 'string' || typeof input.specMarkdown !== 'string') {
        throw new TailAgentError('INVALID_REQUEST', 'title, playbookName, and specMarkdown are required', 400);
      }
      if (input.workspaceId !== undefined && input.workspaceId !== null && !isWorkspaceId(input.workspaceId)) {
        throw new TailAgentError('INVALID_WORKSPACE_ID', `Invalid workspaceId: ${String(input.workspaceId)}`, 400);
      }
      if (input.mode !== undefined && !isTaskMode(input.mode)) {
        throw new TailAgentError('INVALID_TASK_MODE', `Invalid task mode: ${String(input.mode)}`, 400);
      }
      if (input.parentTaskId !== undefined && input.parentTaskId !== null && !isTaskId(input.parentTaskId)) {
        throw new TailAgentError('INVALID_TASK_ID', `Invalid parentTaskId: ${String(input.parentTaskId)}`, 400);
      }
      if (input.dependsOnTaskId !== undefined && input.dependsOnTaskId !== null && !isTaskId(input.dependsOnTaskId)) {
        throw new TailAgentError('INVALID_TASK_ID', `Invalid dependsOnTaskId: ${String(input.dependsOnTaskId)}`, 400);
      }
      return node.createTaskDraft({
        roomId: input.roomId,
        title: input.title,
        playbookName: input.playbookName,
        specMarkdown: input.specMarkdown,
        ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
        ...(input.parentTaskId !== undefined ? { parentTaskId: input.parentTaskId } : {}),
        ...(input.dependsOnTaskId !== undefined ? { dependsOnTaskId: input.dependsOnTaskId } : {}),
        ...(typeof input.baseBranch === 'string' || input.baseBranch === null ? { baseBranch: input.baseBranch } : {}),
        ...(input.mode !== undefined ? { mode: input.mode } : {}),
        ...(typeof input.changeNote === 'string' || input.changeNote === null ? { changeNote: input.changeNote } : {}),
        authorKind: 'human',
      });
    }

    case 'taskRevise': {
      if (!isTaskId(input.taskId)) {
        throw new TailAgentError('INVALID_TASK_ID', `Invalid taskId: ${String(input.taskId)}`, 400);
      }
      if (typeof input.expectedRev !== 'number' || !Number.isInteger(input.expectedRev) || input.expectedRev < 1) {
        throw new TailAgentError('INVALID_EXPECTED_REV', 'expectedRev must be a positive integer', 400);
      }
      if (typeof input.specMarkdown !== 'string') {
        throw new TailAgentError('INVALID_REQUEST', 'specMarkdown is required', 400);
      }
      if (input.workspaceId !== undefined && input.workspaceId !== null && !isWorkspaceId(input.workspaceId)) {
        throw new TailAgentError('INVALID_WORKSPACE_ID', `Invalid workspaceId: ${String(input.workspaceId)}`, 400);
      }
      if (input.mode !== undefined && !isTaskMode(input.mode)) {
        throw new TailAgentError('INVALID_TASK_MODE', `Invalid task mode: ${String(input.mode)}`, 400);
      }
      if (input.dependsOnTaskId !== undefined && input.dependsOnTaskId !== null && !isTaskId(input.dependsOnTaskId)) {
        throw new TailAgentError('INVALID_TASK_ID', `Invalid dependsOnTaskId: ${String(input.dependsOnTaskId)}`, 400);
      }
      return node.reviseTask({
        taskId: input.taskId,
        expectedRev: input.expectedRev,
        specMarkdown: input.specMarkdown,
        ...(typeof input.title === 'string' ? { title: input.title } : {}),
        ...(typeof input.playbookName === 'string' ? { playbookName: input.playbookName } : {}),
        ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
        ...(input.dependsOnTaskId !== undefined ? { dependsOnTaskId: input.dependsOnTaskId } : {}),
        ...(typeof input.baseBranch === 'string' || input.baseBranch === null ? { baseBranch: input.baseBranch } : {}),
        ...(input.mode !== undefined ? { mode: input.mode } : {}),
        ...(typeof input.changeNote === 'string' || input.changeNote === null ? { changeNote: input.changeNote } : {}),
        authorKind: 'human',
      });
    }

    case 'taskRequestMouthIterate': {
      if (!isTaskId(input.taskId)) {
        throw new TailAgentError('INVALID_TASK_ID', `Invalid taskId: ${String(input.taskId)}`, 400);
      }
      const instruction = typeof input.instruction === 'string' ? input.instruction.trim() : '';
      if (!instruction) {
        throw new TailAgentError('INVALID_REQUEST', 'instruction is required', 400);
      }
      const detail = node.getTaskDetail(input.taskId);
      const task = detail.task;
      const room = node.listRooms().find((r) => r.roomId === task.roomId);
      if (!room) {
        throw new TailAgentError('ROOM_NOT_FOUND', `Room not found: ${task.roomId}`, 404);
      }
      const selfInfo = node.getSelfInfo();
      const localAgent = room.members.find((m) => m.kind === 'agent' && m.peerId === selfInfo.peerId);
      const mentionHandle = localAgent?.handle ?? selfInfo.agentHandle;
      return node.sendHumanMessage(
        task.roomId,
        `@${mentionHandle} [Revise Task ${task.taskId} · expectedRev=${task.currentRev}] ${instruction}`,
      );
    }

    case 'taskConfirm': {
      if (!isTaskId(input.taskId)) {
        throw new TailAgentError('INVALID_TASK_ID', `Invalid taskId: ${String(input.taskId)}`, 400);
      }
      if (typeof input.expectedRev !== 'number' || !Number.isInteger(input.expectedRev) || input.expectedRev < 1) {
        throw new TailAgentError('INVALID_EXPECTED_REV', 'expectedRev must be a positive integer', 400);
      }
      return node.confirmTask({ taskId: input.taskId, expectedRev: input.expectedRev });
    }

    case 'taskCancel': {
      if (!isTaskId(input.taskId)) {
        throw new TailAgentError('INVALID_TASK_ID', `Invalid taskId: ${String(input.taskId)}`, 400);
      }
      return node.cancelTask({ taskId: input.taskId });
    }

    case 'taskStop': {
      if (!isTaskId(input.taskId)) {
        throw new TailAgentError('INVALID_TASK_ID', `Invalid taskId: ${String(input.taskId)}`, 400);
      }
      return node.stopTask(input.taskId);
    }

    case 'taskPlanUpdateStep':
    case 'task.planUpdateStep': {
      if (!isTaskId(input.taskId)) {
        throw new TailAgentError('INVALID_TASK_ID', `Invalid taskId: ${String(input.taskId)}`, 400);
      }
      if (typeof input.stepId !== 'string' || !input.stepId.trim()) {
        throw new TailAgentError('INVALID_PLAN_STEP', 'stepId is required', 400);
      }
      if (input.status !== undefined && !isTaskPlanStepStatus(input.status)) {
        throw new TailAgentError('INVALID_PLAN_STEP_STATUS', `Invalid plan step status: ${String(input.status)}`, 400);
      }
      const evidence =
        input.evidence === null
          ? null
          : typeof input.evidence === 'string'
            ? input.evidence
            : undefined;
      const durationMs =
        input.durationMs === null
          ? null
          : typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
            ? input.durationMs
            : undefined;
      const statusSummary =
        input.statusSummary === null
          ? null
          : typeof input.statusSummary === 'string'
            ? input.statusSummary
            : undefined;
      return node.updateTaskPlanStep({
        taskId: input.taskId,
        stepId: input.stepId.trim(),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(typeof input.title === 'string' ? { title: input.title } : {}),
        ...(evidence !== undefined ? { evidence } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(statusSummary !== undefined ? { statusSummary } : {}),
      });
    }

    case 'taskPlanAddStep':
    case 'task.planAddStep': {
      if (!isTaskId(input.taskId)) {
        throw new TailAgentError('INVALID_TASK_ID', `Invalid taskId: ${String(input.taskId)}`, 400);
      }
      if (typeof input.title !== 'string' || !input.title.trim()) {
        throw new TailAgentError('INVALID_PLAN_STEP', 'title is required', 400);
      }
      if (input.status !== undefined && !isTaskPlanStepStatus(input.status)) {
        throw new TailAgentError('INVALID_PLAN_STEP_STATUS', `Invalid plan step status: ${String(input.status)}`, 400);
      }
      return node.addTaskPlanStep({
        taskId: input.taskId,
        title: input.title,
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(typeof input.evidence === 'string' ? { evidence: input.evidence } : {}),
        ...(input.statusSummary === null || typeof input.statusSummary === 'string'
          ? { statusSummary: input.statusSummary }
          : {}),
        ...(typeof input.addedDynamically === 'boolean' ? { addedDynamically: input.addedDynamically } : {}),
      });
    }

    case 'nodeSettingsGet':
      return node.getNodeSettings();

    case 'nodeSettingsUpdate': {
      const patch: Partial<NodeAgentSettings> = {};
      if (typeof input.defaultWorkspaceRoot === 'string') {
        Object.assign(patch, { defaultWorkspaceRoot: input.defaultWorkspaceRoot });
      }
      if (input.permissionPreset !== undefined) {
        if (!isNodePermissionPreset(input.permissionPreset)) {
          throw new TailAgentError('INVALID_PERMISSION_PRESET', 'Invalid permissionPreset', 400);
        }
        Object.assign(patch, { permissionPreset: input.permissionPreset });
      }
      if (typeof input.mouthProvider === 'string') Object.assign(patch, { mouthProvider: input.mouthProvider });
      if (typeof input.mouthModel === 'string') Object.assign(patch, { mouthModel: input.mouthModel });
      if (typeof input.brainCli === 'string') Object.assign(patch, { brainCli: input.brainCli });
      if (typeof input.brainModel === 'string') Object.assign(patch, { brainModel: input.brainModel });
      if (typeof input.handCli === 'string') Object.assign(patch, { handCli: input.handCli });
      if (typeof input.handModel === 'string') Object.assign(patch, { handModel: input.handModel });
      return node.updateNodeSettings(patch);
    }

    case 'fleetSnapshot':
      node.refreshRemoteFleetTelemetry();
      return node.getFleetSnapshot();

    case 'taskDispatchRemote': {
      if (!isTaskId(input.taskId)) {
        throw new TailAgentError('INVALID_TASK_ID', `Invalid taskId: ${String(input.taskId)}`, 400);
      }
      if (!isPeerId(input.targetPeerId)) {
        throw new TailAgentError('INVALID_PEER_ID', `Invalid targetPeerId: ${String(input.targetPeerId)}`, 400);
      }
      const sessionPolicy = input.sessionPolicy === 'fresh-blind' || input.sessionPolicy === 'reuse-preferred'
        ? input.sessionPolicy
        : undefined;
      return node.dispatchTaskToPeer({
        taskId: input.taskId,
        targetPeerId: input.targetPeerId,
        ...(sessionPolicy ? { sessionPolicy } : {}),
        ...(typeof input.branch === 'string' && input.branch.trim() ? { branch: input.branch.trim() } : {}),
        ...(typeof input.baseRef === 'string' && input.baseRef.trim() ? { baseRef: input.baseRef.trim() } : {}),
      });
    }

    case 'taskBlindReview': {
      if (!isTaskId(input.parentTaskId)) {
        throw new TailAgentError('INVALID_TASK_ID', `Invalid parentTaskId: ${String(input.parentTaskId)}`, 400);
      }
      if (input.targetPeerId !== undefined && !isPeerId(input.targetPeerId)) {
        throw new TailAgentError('INVALID_PEER_ID', `Invalid targetPeerId: ${String(input.targetPeerId)}`, 400);
      }
      return node.triggerBlindReview({
        parentTaskId: input.parentTaskId,
        ...(input.targetPeerId !== undefined ? { targetPeerId: input.targetPeerId } : {}),
        ...(typeof input.specMarkdown === 'string' && input.specMarkdown.trim() ? { specMarkdown: input.specMarkdown } : {}),
        ...(typeof input.playbookName === 'string' && input.playbookName.trim() ? { playbookName: input.playbookName } : {}),
      });
    }

    case 'taskLinkDependency': {
      if (!isTaskId(input.taskId)) {
        throw new TailAgentError('INVALID_TASK_ID', `Invalid taskId: ${String(input.taskId)}`, 400);
      }
      if (input.dependsOnTaskId !== null && input.dependsOnTaskId !== undefined && !isTaskId(input.dependsOnTaskId)) {
        throw new TailAgentError('INVALID_TASK_ID', `Invalid dependsOnTaskId: ${String(input.dependsOnTaskId)}`, 400);
      }
      return node.linkTaskDependency({
        taskId: input.taskId,
        dependsOnTaskId: input.dependsOnTaskId ?? null,
        ...(typeof input.baseBranch === 'string' || input.baseBranch === null ? { baseBranch: input.baseBranch } : {}),
      });
    }

    case 'gcAuditRun': {
      if (input.projectId !== undefined && !isProjectId(input.projectId)) {
        throw new TailAgentError('INVALID_PROJECT_ID', `Invalid projectId: ${String(input.projectId)}`, 400);
      }
      return node.runProjectGcAudit(input.projectId);
    }

    case 'gcAuditList': {
      if (input.projectId !== undefined && !isProjectId(input.projectId)) {
        throw new TailAgentError('INVALID_PROJECT_ID', `Invalid projectId: ${String(input.projectId)}`, 400);
      }
      return node.listMaintenanceAudits(input.projectId);
    }

    case 'gcAuditConfirm': {
      if (!isAuditId(input.auditId)) {
        throw new TailAgentError('INVALID_AUDIT_ID', `Invalid auditId: ${String(input.auditId)}`, 400);
      }
      const workspacePaths = Array.isArray(input.workspacePaths)
        ? input.workspacePaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
        : undefined;
      return node.confirmGcCleanup({
        auditId: input.auditId,
        ...(workspacePaths ? { workspacePaths } : {}),
      });
    }

    case 'gcAuditDismiss': {
      if (!isAuditId(input.auditId)) {
        throw new TailAgentError('INVALID_AUDIT_ID', `Invalid auditId: ${String(input.auditId)}`, 400);
      }
      return node.dismissGcAudit(input.auditId);
    }

    case 'mergeStackInspect': {
      if (input.projectId !== undefined && !isProjectId(input.projectId)) {
        throw new TailAgentError('INVALID_PROJECT_ID', `Invalid projectId: ${String(input.projectId)}`, 400);
      }
      return node.inspectMergeStack(input.projectId);
    }

    case 'mergeTaskExecute': {
      if (!isTaskId(input.taskId)) {
        throw new TailAgentError('INVALID_TASK_ID', `Invalid taskId: ${String(input.taskId)}`, 400);
      }
      if (input.strategy !== undefined && !isMergeStrategy(input.strategy)) {
        throw new TailAgentError('INVALID_STRATEGY', `Invalid merge strategy: ${String(input.strategy)}`, 400);
      }
      return node.executeTaskMerge({
        taskId: input.taskId,
        ...(input.strategy !== undefined ? { strategy: input.strategy } : {}),
      });
    }

    case 'mergeStackExecute': {
      if (input.projectId !== undefined && !isProjectId(input.projectId)) {
        throw new TailAgentError('INVALID_PROJECT_ID', `Invalid projectId: ${String(input.projectId)}`, 400);
      }
      if (input.strategy !== undefined && !isMergeStrategy(input.strategy)) {
        throw new TailAgentError('INVALID_STRATEGY', `Invalid merge strategy: ${String(input.strategy)}`, 400);
      }
      let taskIds: TaskId[] | undefined;
      if (Array.isArray(input.taskIds)) {
        taskIds = [];
        for (const id of input.taskIds) {
          if (!isTaskId(id)) {
            throw new TailAgentError('INVALID_TASK_ID', `Invalid taskId: ${String(id)}`, 400);
          }
          taskIds.push(id);
        }
      }
      return node.executeMergeStack({
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        ...(taskIds ? { taskIds } : {}),
        ...(input.strategy !== undefined ? { strategy: input.strategy } : {}),
      });
    }

    case 'handRunnersList':
      return node.listHandRunners();

    default:
      throw new TailAgentError('UNKNOWN_ACTION', `Unknown TailAgent RPC action: ${String(action)}`, 404);
  }
}

const VALID_ACTIONS = new Set<string>([
  'state',
  'refreshDiscovery',
  'createPairCode',
  'matchLan',
  'matchTailnet',
  'approveMatch',
  'dismatch',
  'createRoom',
  'inviteRoomPeers',
  'roomMessages',
  'sendMessage',
  'updateProfile',
  'createRoomInvite',
  'revokeRoomInvite',
  'refreshLanInvites',
  'joinLanRoom',
  'approveRoomKnock',
  'rejectRoomKnock',
  'setRoomGuestAgentPolicy',
  'approveAgentWake',
  'denyAgentWake',
  'kickRoomGuest',
  'promoteGuestToPeer',
  'closeRoom',
  'stopAgentTurn',
  'decideAgentToolApproval',
  'playbookList',
  'playbook.list',
  'playbookGet',
  'playbook.get',
  'workspaceList',
  'workspaceDiscover',
  'workspaceRefresh',
  'roomBindWorkspace',
  'roomUnbindWorkspace',
  'taskList',
  'taskDetail',
  'taskCreate',
  'taskRevise',
  'taskRequestMouthIterate',
  'taskConfirm',
  'taskCancel',
  'taskStop',
  'taskPlanUpdateStep',
  'task.planUpdateStep',
  'taskPlanAddStep',
  'task.planAddStep',
  'nodeSettingsGet',
  'nodeSettingsUpdate',
  'fleetSnapshot',
  'taskDispatchRemote',
  'taskBlindReview',
  'taskLinkDependency',
  'gcAuditRun',
  'gcAuditList',
  'gcAuditConfirm',
  'gcAuditDismiss',
  'mergeStackInspect',
  'mergeTaskExecute',
  'mergeStackExecute',
  'handRunnersList',
]);

const MAX_RPC_BODY_BYTES = 512 * 1024;

/**
 * Registers carrier-agnostic owner-authenticated routes under `/api/*` via
 * `@deepseek-ai/dsh-client-connection`, working identically in both `dsh web`
 * and `dsh desktop` (`dsh-app://`).
 */
export function mountTailAgentApiRoutes(ctx: Context, node: TailAgentNode): () => void {
  const encoder = new TextEncoder();
  const activeStreams = new Set<() => void>();

  const disposeRpc = ctx.connection.fetch.register({
    path: TAILAGENT_RPC_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request: Request): Promise<Response> => {
      try {
        const contentLength = Number(request.headers.get('content-length') ?? '0');
        if (Number.isFinite(contentLength) && contentLength > MAX_RPC_BODY_BYTES) {
          throw new TailAgentError('PAYLOAD_TOO_LARGE', 'Request body exceeds 512 KiB', 413);
        }
        const rawText = await request.text();
        if (Buffer.byteLength(rawText, 'utf8') > MAX_RPC_BODY_BYTES) {
          throw new TailAgentError('PAYLOAD_TOO_LARGE', 'Request body exceeds 512 KiB', 413);
        }
        let parsed: unknown;
        try {
          parsed = rawText.trim() ? JSON.parse(rawText) : {};
        } catch {
          throw new TailAgentError('INVALID_JSON', 'Request body must be valid JSON', 400);
        }
        if (!isRecord(parsed) || typeof parsed.action !== 'string' || !VALID_ACTIONS.has(parsed.action)) {
          throw new TailAgentError('INVALID_ACTION', 'A valid TailAgent RPC action is required', 400);
        }
        const data = await dispatchRpc(node, parsed.action as TailAgentRpcAction, parsed.payload);
        return jsonEnvelope(200, { ok: true, data });
      } catch (err) {
        if (err instanceof TailAgentError) {
          return jsonEnvelope(err.statusCode, {
            ok: false,
            error: {
              code: err.code,
              message: err.message,
              ...(err.details ? { details: err.details } : {}),
            },
          });
        }
        ctx.logger.warn('TailAgent RPC error', {
          error: err instanceof Error ? err.message : String(err),
        });
        return jsonEnvelope(500, { ok: false, error: { code: 'INTERNAL_ERROR', message: 'TailAgent request failed' } });
      }
    },
  });

  const disposeEvents = ctx.connection.fetch.register({
    path: TAILAGENT_EVENTS_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request: Request): Promise<Response> => {
      let closeStream = () => {};

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let closed = false;
          let keepalive: NodeJS.Timeout | undefined;
          let unsubscribe = () => {};

          const cleanup = (closeController: boolean) => {
            if (closed) return;
            closed = true;
            activeStreams.delete(closeStream);
            if (keepalive) {
              clearInterval(keepalive);
              keepalive = undefined;
            }
            unsubscribe();
            request.signal.removeEventListener('abort', onAbort);
            if (closeController) {
              try {
                controller.close();
              } catch {
                // Stream already closed or cancelled.
              }
            }
          };

          const write = (chunk: string) => {
            if (closed) return;
            try {
              controller.enqueue(encoder.encode(chunk));
            } catch {
              cleanup(false);
            }
          };

          const onAbort = () => cleanup(true);
          closeStream = () => cleanup(true);
          activeStreams.add(closeStream);

          if (request.signal.aborted) {
            cleanup(true);
            return;
          }
          request.signal.addEventListener('abort', onAbort, { once: true });

          write(':connected\n\n');

          unsubscribe = node.subscribe((event) => {
            write(`data: ${JSON.stringify(event)}\n\n`);
          });

          keepalive = setInterval(() => {
            write(':keepalive\n\n');
          }, 15_000);
          keepalive.unref();
        },
        cancel() {
          closeStream();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          'x-accel-buffering': 'no',
        },
      });
    },
  });

  return () => {
    for (const close of [...activeStreams]) {
      close();
    }
    activeStreams.clear();
    void disposeRpc();
    void disposeEvents();
  };
}
