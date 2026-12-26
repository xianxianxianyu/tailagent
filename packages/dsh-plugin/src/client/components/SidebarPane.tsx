import {
  IconFolderOpenOutlineRegular,
  IconLinkOutlineRegular,
  IconPlusOutlineRegular,
  IconSettingsOutlineRegular,
  IconTrashOutlineRegular,
  IconWorkspaceTreeOutlineRegular,
  Tag,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client';
import type { Room, RoomWorkspaceBindingView, TailAgentStateSnapshot } from '../../shared/api.ts';
import type { TailAgentLocaleKey } from '../locales.ts';
import { formatTemplate, isRoomGuestOnSelf } from '../utils.ts';

interface SidebarPaneProps {
  readonly open: boolean;
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly activeRoom: Room | null;
  readonly selectedRoomId: string | null;
  readonly unreadByRoom: Readonly<Record<string, number>>;
  readonly roomWorkspaces: readonly RoomWorkspaceBindingView[];
  readonly t: (key: TailAgentLocaleKey, vars?: Readonly<Record<string, string | number>>) => string;
  readonly onCloseMobile: () => void;
  readonly onSelectRoom: (roomId: string) => void;
  readonly onOpenCreateRoom: () => void;
  readonly onOpenJoinLanRoom: () => void;
  readonly onOpenBindWorkspace: () => void;
  readonly onUnbindWorkspace: (roomId: string, workspaceId: string) => void;
  readonly onOpenFleet: () => void;
  readonly onOpenSettings: () => void;
}

export function SidebarPane({
  open,
  snapshot,
  activeRoom,
  selectedRoomId,
  unreadByRoom,
  roomWorkspaces,
  t,
  onCloseMobile,
  onSelectRoom,
  onOpenCreateRoom,
  onOpenJoinLanRoom,
  onOpenBindWorkspace,
  onUnbindWorkspace,
  onOpenFleet,
  onOpenSettings,
}: SidebarPaneProps) {
  const isGuestInActiveRoom = isRoomGuestOnSelf(activeRoom, snapshot);

  return (
    <aside className={`ta-left${open ? ' ta-open' : ''}`} data-testid="ta-rooms-sidebar" aria-label={t('nav.title')}>
      <div className="ta-self-header">
        <div className="ta-self-identity">
          <div className="ta-self-title-row">
            <span className="ta-self-title">{snapshot?.self.displayName ?? 'TailAgent'}</span>
          </div>
          <div className="ta-self-meta">
            {snapshot ? `@${snapshot.self.agentHandle} · :${snapshot.self.peerPort}` : t('common.loading')}
          </div>
        </div>
        <Tooltip label={t('topnav.settings')} side="bottom">
          <button
            type="button"
            className="ta-icon-btn"
            data-testid="ta-sidebar-settings-btn"
            aria-label={t('topnav.settings')}
            onClick={onOpenSettings}
          >
            <IconSettingsOutlineRegular size={14} />
          </button>
        </Tooltip>
      </div>

      <div className="ta-left-scroll">
        {/* Rooms */}
        <section className="ta-section">
          <div className="ta-section-head">
            <span>{t('sidebar.rooms')}</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
              <Tooltip label={t('sidebar.joinLanRoom')} side="right">
                <button
                  type="button"
                  className="ta-icon-btn"
                  data-testid="ta-join-lan-room-btn"
                  aria-label={t('sidebar.joinLanRoom')}
                  onClick={onOpenJoinLanRoom}
                >
                  <IconLinkOutlineRegular size={13} />
                </button>
              </Tooltip>
              <Tooltip label={t('sidebar.createRoom')} side="right">
                <button
                  type="button"
                  className="ta-icon-btn"
                  data-testid="ta-create-room-btn"
                  aria-label={t('sidebar.createRoom')}
                  onClick={onOpenCreateRoom}
                >
                  <IconPlusOutlineRegular size={14} />
                </button>
              </Tooltip>
            </div>
          </div>

          {!snapshot || snapshot.rooms.length === 0 ? (
            <div className="ta-empty-hint">{t('sidebar.noRooms')}</div>
          ) : (
            snapshot.rooms.map((room) => {
              const unread = unreadByRoom[room.roomId] ?? 0;
              const isOwner = room.ownerPeerId === snapshot.self.peerId;
              const active = room.roomId === selectedRoomId;
              const isGuestRoom = !isOwner && Boolean(
                snapshot.roomGuests?.some((g) => g.roomId === room.roomId && g.role === 'host'),
              );
              const hasPending = Boolean(
                snapshot.pendingKnocks?.some((k) => k.roomId === room.roomId) ||
                snapshot.pendingAgentApprovals?.some((a) => a.roomId === room.roomId),
              );
              const taskCount = (snapshot.tasksByRoom?.[room.roomId] ?? []).length;
              return (
                <button
                  key={room.roomId}
                  type="button"
                  data-testid={`ta-room-${room.roomId}`}
                  className={`ta-room-row${active ? ' ta-active' : ''}`}
                  onClick={() => {
                    onSelectRoom(room.roomId);
                    onCloseMobile();
                  }}
                >
                  <span className="ta-room-hash" aria-hidden="true">#</span>
                  <span className="ta-room-name">{room.name}</span>
                  {room.closedAt !== null && <Tag tone="neutral">{t('sidebar.closedBadge')}</Tag>}
                  {isGuestRoom && room.closedAt === null && <Tag tone="warning">{t('sidebar.guestBadge')}</Tag>}
                  {hasPending && <span className="ta-room-pending-dot" />}
                  {room.circuitBrokenChainId && (
                    <span className="ta-room-breaker-dot" title={t('room.circuitBroken')} />
                  )}
                  {taskCount > 0 && unread === 0 && !hasPending && (
                    <span className="ta-room-count-chip">{taskCount}</span>
                  )}
                  {unread > 0 && <span className="ta-room-unread">{unread > 99 ? '99+' : unread}</span>}
                </button>
              );
            })
          )}
        </section>

        {/* Active Room Bound Workspaces */}
        {activeRoom && (
          <section className="ta-section" data-testid="ta-sidebar-workspaces">
            <div className="ta-section-head">
              <span>{t('sidebar.workspaces')}</span>
              {!isGuestInActiveRoom && activeRoom.closedAt === null && (
                <Tooltip label={t('sidebar.addWorkspace')} side="right">
                  <button
                    type="button"
                    className="ta-icon-btn"
                    data-testid="ta-add-workspace-btn"
                    aria-label={t('sidebar.addWorkspace')}
                    onClick={onOpenBindWorkspace}
                  >
                    <IconPlusOutlineRegular size={14} />
                  </button>
                </Tooltip>
              )}
            </div>

            {roomWorkspaces.length === 0 ? (
              <div className="ta-empty-hint">{t('sidebar.noWorkspaces')}</div>
            ) : (
              roomWorkspaces.map((binding) => (
                <div
                  key={binding.workspaceId}
                  className="ta-ws-sidebar-row"
                  data-testid={`ta-sidebar-ws-${binding.workspaceId}`}
                >
                  <button
                    type="button"
                    className="ta-ws-sidebar-main"
                    title={binding.workspace.path}
                    onClick={() => {
                      if (!isGuestInActiveRoom && activeRoom.closedAt === null) {
                        onOpenBindWorkspace();
                      }
                      onCloseMobile();
                    }}
                  >
                    <IconFolderOpenOutlineRegular size={13} />
                    <span className="ta-ws-sidebar-text">
                      <span className="ta-ws-sidebar-name">{binding.projectName}</span>
                      <span className="ta-ws-sidebar-meta">
                        <Tag tone={binding.workspace.kind === 'main' ? 'info' : 'warning'}>
                          {binding.workspace.kind}
                        </Tag>
                        <span className="ta-mono-muted">{binding.workspace.branch ?? 'detached'}</span>
                        {binding.workspace.isDirty && (
                          <span className="ta-ws-dirty-dot" title={formatTemplate(t('sidebar.wsDirty'), { count: binding.workspace.dirtyCount })} />
                        )}
                      </span>
                    </span>
                  </button>
                  {!isGuestInActiveRoom && (
                    <button
                      type="button"
                      className="ta-icon-btn"
                      aria-label={t('sidebar.unbindWorkspace')}
                      onClick={() => onUnbindWorkspace(activeRoom.roomId, binding.workspaceId)}
                    >
                      <IconTrashOutlineRegular size={12} />
                    </button>
                  )}
                </div>
              ))
            )}
          </section>
        )}
      </div>

      <div className="ta-left-footer">
        <button
          type="button"
          className="ta-footer-nav-btn"
          onClick={() => {
            onOpenFleet();
            onCloseMobile();
          }}
        >
          <IconWorkspaceTreeOutlineRegular size={14} />
          <span>{t('sidebar.navFleet')}</span>
        </button>
        <button
          type="button"
          className="ta-footer-nav-btn"
          onClick={() => {
            onOpenSettings();
            onCloseMobile();
          }}
        >
          <IconSettingsOutlineRegular size={14} />
          <span>{t('sidebar.navSettings')}</span>
        </button>
      </div>
    </aside>
  );
}
