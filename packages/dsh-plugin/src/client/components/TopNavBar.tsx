import {
  IconRefreshOutlineRegular,
  IconSettingsOutlineRegular,
  IconWorkspaceTreeOutlineRegular,
  StateDot,
  Tag,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client';
import type { FleetSnapshot, GcAuditItem, TailAgentStateSnapshot } from '../../shared/api.ts';
import type { TailAgentLocaleKey } from '../locales.ts';
import type { TailAgentMainView } from '../store.ts';
import type { ConnectionStatus } from '../transport.ts';
import { formatTemplate } from '../utils.ts';

interface TopNavBarProps {
  readonly activeView: TailAgentMainView;
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly fleet: FleetSnapshot | null;
  readonly connectionStatus: ConnectionStatus;
  readonly t: (key: TailAgentLocaleKey, vars?: Readonly<Record<string, string | number>>) => string;
  readonly onSelectView: (view: TailAgentMainView) => void;
  readonly onRefresh: () => void;
}

function countPendingSafeGc(snapshot: TailAgentStateSnapshot | null, fleet: FleetSnapshot | null): number {
  const audits = fleet?.gcAudits ?? snapshot?.gcAudits ?? [];
  let total = 0;
  for (const audit of audits) {
    if (audit.kind !== 'worktree_gc' || audit.status !== 'pending_confirm') continue;
    try {
      const items = JSON.parse(audit.itemsJson) as GcAuditItem[];
      if (Array.isArray(items)) {
        total += items.filter((item) => item.bucket === 'safe_to_remove' && !item.removed).length;
      }
    } catch {
      // ignore malformed json
    }
  }
  return total;
}

export function TopNavBar({
  activeView,
  snapshot,
  fleet,
  connectionStatus,
  t,
  onSelectView,
  onRefresh,
}: TopNavBarProps) {
  let runningCount = 0;
  let pendingMergeCount = 0;

  if (fleet?.nodes && fleet.nodes.length > 0) {
    for (const node of fleet.nodes) {
      runningCount += node.taskCounts.running;
      pendingMergeCount += node.pendingMergeCount ?? 0;
    }
  } else if (snapshot?.tasksByRoom) {
    for (const tasks of Object.values(snapshot.tasksByRoom)) {
      for (const task of tasks) {
        if (
          task.status === 'dispatching' ||
          task.status === 'running' ||
          task.status === 'awaiting_approval' ||
          task.status === 'verifying'
        ) {
          runningCount += 1;
        } else if (task.status === 'ready_to_merge') {
          pendingMergeCount += 1;
        }
      }
    }
  }

  const pendingGcCount = countPendingSafeGc(snapshot, fleet);
  const alertCount =
    (snapshot?.pendingMatches.length ?? 0) +
    (snapshot?.pendingKnocks.length ?? 0) +
    (snapshot?.pendingAgentApprovals.length ?? 0);

  const hasAttention = runningCount > 0 || pendingGcCount > 0 || pendingMergeCount > 0 || alertCount > 0;
  const dotState =
    connectionStatus !== 'live'
      ? 'warning'
      : runningCount > 0
        ? 'ongoing'
        : pendingGcCount > 0 || pendingMergeCount > 0 || alertCount > 0
          ? 'warning'
          : 'done';

  const pulseSegments: string[] = [];
  if (runningCount > 0) {
    pulseSegments.push(formatTemplate(t('topnav.pulseRunning'), { count: runningCount }));
  }
  if (pendingGcCount > 0) {
    pulseSegments.push(formatTemplate(t('topnav.pulseGcReady'), { count: pendingGcCount }));
  }
  if (pendingMergeCount > 0) {
    pulseSegments.push(formatTemplate(t('topnav.pulseMergeReady'), { count: pendingMergeCount }));
  }
  const pulseText = pulseSegments.length > 0 ? pulseSegments.join(' · ') : t('topnav.pulseIdle');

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
            {(pendingGcCount > 0 || pendingMergeCount > 0) && (
              <span className="ta-topnav-alert-dot" />
            )}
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
          className={`ta-pulse-pill${hasAttention ? ' ta-pulse-attention' : ''}`}
          data-testid="ta-pulse-pill"
          onClick={() => onSelectView('fleet')}
        >
          <StateDot state={dotState} size={6} />
          <span>{pulseText}</span>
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
