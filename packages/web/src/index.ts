import type { PlaneKind, Room, SessionRecord } from "@tailagent/kernel";

export const WEB_PLANE: PlaneKind = "ui_shell";

export interface LiveSessionPanelSnapshot {
  activeRoom: Room | null;
  sessions: SessionRecord[];
}
