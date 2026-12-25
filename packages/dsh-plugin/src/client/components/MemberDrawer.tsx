import {
  IconCheckOutlineRegular,
  IconCloseOutlineRegular,
  IconTrashOutlineRegular,
  Tag,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client';
import type { Room, RoomMember, TailAgentStateSnapshot } from '../../shared/api.ts';
import type { TailAgentLocaleKey } from '../locales.ts';
import {
  avatarBackground,
  avatarInitials,
  formatTemplate,
  memberDisplayName,
  peerBadgeInfo,
  resolveHumanDevicesInfo,
} from '../utils.ts';

interface MemberDrawerProps {
  readonly open: boolean;
  readonly embedded?: boolean;
  readonly room: Room;
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly t: (key: TailAgentLocaleKey, vars?: Readonly<Record<string, string | number>>) => string;
  readonly onClose: () => void;
  readonly onMention: (handle: string) => void;
  readonly onRequestDismatch: (peerId: string, name: string) => void;
  readonly onKickGuest: (roomId: string, peerId: string) => void;
  readonly onPromoteGuest: (roomId: string, peerId: string) => void;
}

function MemberRow({
  member,
  room,
  snapshot,
  t,
  onMention,
  onRequestDismatch,
  onKickGuest,
  onPromoteGuest,
}: {
  readonly member: RoomMember;
  readonly room: Room;
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly t: (key: TailAgentLocaleKey, vars?: Readonly<Record<string, string | number>>) => string;
  readonly onMention: (handle: string) => void;
  readonly onRequestDismatch: (peerId: string, name: string) => void;
  readonly onKickGuest: (roomId: string, peerId: string) => void;
  readonly onPromoteGuest: (roomId: string, peerId: string) => void;
}) {
  const isAgent = member.kind === 'agent';
  const isOwner = Boolean(snapshot && room.ownerPeerId === snapshot.self.peerId);
  const isGuest = Boolean(member.isGuest);
  const peerInfo = peerBadgeInfo(member.peerId, snapshot);
  const humanInfo = isAgent ? null : resolveHumanDevicesInfo(member, snapshot);
  const displayName = memberDisplayName(member, member.handle);
  const isMultiDeviceHuman = Boolean(humanInfo && humanInfo.deviceIds.length > 1);
  const primaryTitle = isAgent ? peerInfo.machine : displayName;
  const isOnline = humanInfo ? humanInfo.anyOnline : peerInfo.online;
  const canDismatch = !isGuest && (isAgent
    ? Boolean(!snapshot || member.peerId !== snapshot.self.peerId)
    : Boolean(humanInfo && !humanInfo.hasLocal && humanInfo.deviceIds.length === 1));
  const canManageGuest = isOwner && isGuest && room.closedAt === null && member.peerId !== snapshot?.self.peerId;
  const trustTone = isGuest ? 'guest' : (humanInfo ? humanInfo.primaryTrust : peerInfo.trust);
  const trustLabel = isGuest ? t('sidebar.guestBadge') : (humanInfo ? humanInfo.primaryLabel : peerInfo.label);

  return (
    <div className="ta-member-row" data-testid={`ta-member-${member.kind}-${member.handle}`}>
      <div className="ta-member-avatar-wrap">
        <div
          className={`ta-avatar ta-sm${isAgent ? ' ta-agent' : ''}`}
          style={{ background: avatarBackground(member.memberId) }}
          aria-hidden="true"
        >
          {avatarInitials(displayName)}
        </div>
        <span
          className={`ta-presence-dot${isOnline ? ' ta-online' : ''}`}
          title={isOnline ? t('common.online') : t('common.offline')}
        />
      </div>
      <div className="ta-member-info">
        <div className="ta-member-name">{primaryTitle}</div>
        <div className="ta-member-sub">
          <span className="ta-member-handle">@{member.handle}</span>
          {isMultiDeviceHuman && humanInfo ? (
            <Tooltip label={humanInfo.deviceNames.join(' · ')} side="left">
              <Tag tone="info">
                {formatTemplate(t('drawer.devicesCount'), { count: humanInfo.deviceIds.length })}
              </Tag>
            </Tooltip>
          ) : (
            <Tag tone={trustTone === 'tailnet' ? 'info' : trustTone === 'shared' || trustTone === 'guest' ? 'warning' : 'neutral'}>
              {trustLabel}
            </Tag>
          )}
        </div>
        {isMultiDeviceHuman && humanInfo && (
          <div className="ta-member-devices" title={humanInfo.deviceNames.join(' · ')}>
            {humanInfo.deviceNames.join(' · ')}
          </div>
        )}
      </div>
      <div className="ta-member-actions">
        <Tooltip label={`@${member.handle}`} side="left">
          <button
            type="button"
            className="ta-icon-btn"
            aria-label={`${t('drawer.mention')} @${member.handle}`}
            onClick={() => onMention(member.handle)}
          >
            @
          </button>
        </Tooltip>
        {canManageGuest && (
          <>
            <Tooltip label={t('drawer.promote')} side="left">
              <button
                type="button"
                className="ta-icon-btn"
                data-testid={`ta-promote-guest-${member.peerId}`}
                aria-label={`${t('drawer.promote')} ${displayName}`}
                onClick={() => onPromoteGuest(room.roomId, member.peerId)}
              >
                <IconCheckOutlineRegular size={13} />
              </button>
            </Tooltip>
            <Tooltip label={t('drawer.kick')} side="left">
              <button
                type="button"
                className="ta-icon-btn"
                data-testid={`ta-kick-guest-${member.peerId}`}
                aria-label={`${t('drawer.kick')} ${displayName}`}
                onClick={() => onKickGuest(room.roomId, member.peerId)}
              >
                <IconTrashOutlineRegular size={13} />
              </button>
            </Tooltip>
          </>
        )}
        {canDismatch && (
          <Tooltip label={t('drawer.dismatch')} side="left">
            <button
              type="button"
              className="ta-icon-btn"
              aria-label={`${t('drawer.dismatch')} ${peerInfo.machine}`}
              onClick={() => onRequestDismatch(member.peerId, peerInfo.machine)}
            >
              <IconTrashOutlineRegular size={13} />
            </button>
          </Tooltip>
        )}
      </div>
    </div>
  );
}

export function MemberDrawer({
  open,
  embedded = false,
  room,
  snapshot,
  t,
  onClose,
  onMention,
  onRequestDismatch,
  onKickGuest,
  onPromoteGuest,
}: MemberDrawerProps) {
  if (!open) return null;

  const humans = room.members.filter((m) => m.kind === 'human');
  const agents = room.members.filter((m) => m.kind === 'agent');

  const groups = (
    <>
      <div>
        <div className="ta-member-group-title">{t('drawer.humans')} — {humans.length}</div>
        {humans.map((m) => (
          <MemberRow
            key={m.memberId}
            member={m}
            room={room}
            snapshot={snapshot}
            t={t}
            onMention={onMention}
            onRequestDismatch={onRequestDismatch}
            onKickGuest={onKickGuest}
            onPromoteGuest={onPromoteGuest}
          />
        ))}
      </div>
      <div>
        <div className="ta-member-group-title">{t('drawer.agents')} — {agents.length}</div>
        {agents.map((m) => (
          <MemberRow
            key={m.memberId}
            member={m}
            room={room}
            snapshot={snapshot}
            t={t}
            onMention={onMention}
            onRequestDismatch={onRequestDismatch}
            onKickGuest={onKickGuest}
            onPromoteGuest={onPromoteGuest}
          />
        ))}
      </div>
    </>
  );

  if (embedded) {
    return <div className="ta-members-embedded">{groups}</div>;
  }

  return (
    <aside className="ta-right" data-testid="ta-member-drawer" aria-label={t('drawer.title')}>
      <div className="ta-right-header">
        <span>{t('drawer.title')} — {room.members.length}</span>
        <button type="button" className="ta-icon-btn" aria-label={t('common.close')} onClick={onClose}>
          <IconCloseOutlineRegular size={14} />
        </button>
      </div>
      <div className="ta-right-scroll">{groups}</div>
    </aside>
  );
}
