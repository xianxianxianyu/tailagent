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
  memberDisplayName,
  peerBadgeInfo,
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
  const peerInfo = peerBadgeInfo(member.peerId, snapshot);
  const displayName = memberDisplayName(member, member.handle);
  const isLocal = Boolean(snapshot && member.peerId === snapshot.self.peerId);
  const isAgent = member.kind === 'agent';

  return (
    <div className="ta-member-row">
      <div className="ta-member-avatar-wrap">
        <div
          className={`ta-avatar ta-sm${isAgent ? ' ta-agent' : ''}`}
          style={{ background: avatarBackground(member.memberId) }}
          aria-hidden="true"
        >
          {avatarInitials(displayName)}
        </div>
        <span
          className={`ta-presence-dot${peerInfo.online ? ' ta-online' : ''}`}
          title={peerInfo.online ? t('common.online') : t('common.offline')}
        />
      </div>
      <div className="ta-member-info">
        <div className="ta-member-name">{peerInfo.machine}</div>
        <div className="ta-member-sub">
          <span className="ta-member-handle">@{member.handle}</span>
          <Tag tone={peerInfo.trust === 'tailnet' ? 'info' : peerInfo.trust === 'shared' ? 'warning' : 'neutral'}>
            {peerInfo.label}
          </Tag>
        </div>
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
        {!isLocal && (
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
