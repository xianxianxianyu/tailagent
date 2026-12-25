import {
  IconRefreshOutlineRegular,
  IconSettingsOutlineRegular,
  IconWorkspaceTreeOutlineRegular,
  StateDot,
  Tag,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client';
import type { TailAgentStateSnapshot } from '../../shared/api.ts';
import type { TailAgentLocaleKey } from '../locales.ts';
import type { TailAgentMainView } from '../store.ts';
import type { ConnectionStatus } from '../transport.ts';
import { formatTemplate } from '../utils.ts';

interface TopNavBarProps {
  readonly activeView: TailAgentMainView;
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly connectionStatus: ConnectionStatus;
  readonly t: (key: TailAgentLocaleKey, vars?: Readonly<Record<string, string | number>>) => string;
  readonly onSelectView: (view: TailAgentMainView) => void;
  readonly onRefresh: () => void;
}

export function TopNavBar({
  activeView,
  snapshot,
  connectionStatus,
  t,
  onSelectView,
  onRefresh,
}: TopNavBarProps) {
  const onlinePeers = (snapshot?.peers ?? []).filter((p) => p.connected).length;
  const onlineNodes = (snapshot ? 1 : 0) + onlinePeers;

  let activeTaskCount = 0;
  if (snapshot?.tasksByRoom) {
    for (const tasks of Object.values(snapshot.tasksByRoom)) {
      for (const task of tasks) {
        if (
          task.status === 'queued' ||
          task.status === 'dispatching' ||
          task.status === 'running' ||
          task.status === 'awaiting_approval' ||
          task.status === 'verifying'
        ) {
          activeTaskCount += 1;
        }
      }
    }
  }

  const alertCount =
    (snapshot?.pendingMatches.length ?? 0) +
    (snapshot?.pendingKnocks.length ?? 0) +
    (snapshot?.pendingAgentApprovals.length ?? 0);

  const dotState =
    connectionStatus === 'live' ? 'done' : connectionStatus === 'connecting' ? 'ongoing' : 'warning';

  return (
    <header className="ta-topnav" data-testid="ta-topnav">
      <div className="ta-topnav-left">
        <span className="ta-topnav-brand">
          <svg
            width={16}
            height={16}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="6.5" cy="12" r="2.5" />
            <circle cx="17.5" cy="6.5" r="2.5" />
            <circle cx="17.5" cy="17.5" r="2.5" />
            <path d="M8.8 10.9L15.2 7.6" />
            <path d="M8.8 13.1L15.2 16.4" />
          </svg>
          <span className="ta-topnav-brand-text">{t('nav.title')}</span>
        </span>

        <nav className="ta-topnav-tabs" aria-label={t('nav.title')}>
          <button
            type="button"
            data-testid="ta-nav-rooms"
            className={`ta-topnav-tab${activeView === 'rooms' ? ' ta-active' : ''}`}
            aria-current={activeView === 'rooms' ? 'page' : undefined}
            onClick={() => onSelectView('rooms')}
          >
            <span>{t('topnav.rooms')}</span>
          </button>
          <button
            type="button"
            data-testid="ta-nav-fleet"
            className={`ta-topnav-tab${activeView === 'fleet' ? ' ta-active' : ''}`}
            aria-current={activeView === 'fleet' ? 'page' : undefined}
            onClick={() => onSelectView('fleet')}
          >
            <IconWorkspaceTreeOutlineRegular size={13} />
            <span>{t('topnav.fleet')}</span>
          </button>
          <button
            type="button"
            data-testid="ta-nav-settings"
            className={`ta-topnav-tab${activeView === 'settings' ? ' ta-active' : ''}`}
            aria-current={activeView === 'settings' ? 'page' : undefined}
            onClick={() => onSelectView('settings')}
          >
            <IconSettingsOutlineRegular size={13} />
            <span>{t('topnav.settings')}</span>
            {alertCount > 0 && (
              <span className="ta-topnav-alert-dot" aria-label={formatTemplate(t('topnav.pulseAlerts'), { count: alertCount })} />
            )}
          </button>
        </nav>
      </div>

      <div className="ta-topnav-right">
        <button
          type="button"
          className="ta-pulse-pill"
          data-testid="ta-pulse-pill"
          onClick={() => onSelectView('fleet')}
        >
          <StateDot state={dotState} size={6} />
          <span>{formatTemplate(t('topnav.pulseNodes'), { count: onlineNodes })}</span>
          <span className="ta-pulse-sep">·</span>
          <span>{formatTemplate(t('topnav.pulseTasks'), { count: activeTaskCount })}</span>
          {alertCount > 0 && (
            <Tag tone="warning">{formatTemplate(t('topnav.pulseAlerts'), { count: alertCount })}</Tag>
          )}
        </button>

        <Tooltip label={t('common.refresh')} side="bottom">
          <button
            type="button"
            className="ta-icon-btn"
            aria-label={t('common.refresh')}
            onClick={onRefresh}
          >
            <IconRefreshOutlineRegular size={14} />
          </button>
        </Tooltip>
      </div>
    </header>
  );
}
