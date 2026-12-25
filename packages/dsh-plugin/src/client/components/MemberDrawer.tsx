import {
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
  readonly room: Room;
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly t: (key: TailAgentLocaleKey, vars?: Readonly<Record<string, string | number>>) => string;
  readonly onClose: () => void;
  readonly onMention: (handle: string) => void;
  readonly onRequestDismatch: (peerId: string, name: string) => void;
}

function MemberRow({
  member,
  snapshot,
  t,
  onMention,
  onRequestDismatch,
}: {
  readonly member: RoomMember;
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly t: (key: TailAgentLocaleKey, vars?: Readonly<Record<string, string | number>>) => string;
  readonly onMention: (handle: string) => void;
  readonly onRequestDismatch: (peerId: string, name: string) => void;
}) {
  const isAgent = member.kind === 'agent';
  const peerInfo = peerBadgeInfo(member.peerId, snapshot);
  const humanInfo = isAgent ? null : resolveHumanDevicesInfo(member, snapshot);
  const displayName = memberDisplayName(member, member.handle);
  const isMultiDeviceHuman = Boolean(humanInfo && humanInfo.deviceIds.length > 1);
  const primaryTitle = isAgent ? peerInfo.machine : displayName;
  const isOnline = humanInfo ? humanInfo.anyOnline : peerInfo.online;
  const canDismatch = isAgent
    ? Boolean(!snapshot || member.peerId !== snapshot.self.peerId)
    : Boolean(humanInfo && !humanInfo.hasLocal && humanInfo.deviceIds.length === 1);
  const trustTone = (humanInfo ? humanInfo.primaryTrust : peerInfo.trust);
  const trustLabel = humanInfo ? humanInfo.primaryLabel : peerInfo.label;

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
            <Tag tone={trustTone === 'tailnet' ? 'info' : trustTone === 'shared' ? 'warning' : 'neutral'}>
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
  room,
  snapshot,
  t,
  onClose,
  onMention,
  onRequestDismatch,
}: MemberDrawerProps) {
  if (!open) return null;

  const humans = room.members.filter((m) => m.kind === 'human');
  const agents = room.members.filter((m) => m.kind === 'agent');

  return (
    <aside className="ta-right" data-testid="ta-member-drawer" aria-label={t('drawer.title')}>
      <div className="ta-right-header">
        <span>{t('drawer.title')} — {room.members.length}</span>
        <button type="button" className="ta-icon-btn" aria-label={t('common.close')} onClick={onClose}>
          <IconCloseOutlineRegular size={14} />
        </button>
      </div>
      <div className="ta-right-scroll">
        <div>
          <div className="ta-member-group-title">{t('drawer.humans')} — {humans.length}</div>
          {humans.map((m) => (
            <MemberRow
              key={m.memberId}
              member={m}
              snapshot={snapshot}
              t={t}
              onMention={onMention}
              onRequestDismatch={onRequestDismatch}
            />
          ))}
        </div>
        <div>
          <div className="ta-member-group-title">{t('drawer.agents')} — {agents.length}</div>
          {agents.map((m) => (
            <MemberRow
              key={m.memberId}
              member={m}
              snapshot={snapshot}
              t={t}
              onMention={onMention}
              onRequestDismatch={onRequestDismatch}
            />
          ))}
        </div>
      </div>
    </aside>
  );
}
