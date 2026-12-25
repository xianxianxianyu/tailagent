import { useMemo, useState } from 'react';
import {
  Button,
  Checkbox,
  IconRefreshOutlineRegular,
  IconTrashOutlineRegular,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives/client';
import type { GcAuditItem, MaintenanceAuditRecord } from '../../shared/api.ts';
import type { TailAgentLocaleKey } from '../locales.ts';
import { formatTemplate } from '../utils.ts';

interface GcAuditCardProps {
  readonly audit: MaintenanceAuditRecord;
  readonly projectName: string;
  readonly t: (key: TailAgentLocaleKey, vars?: Readonly<Record<string, string | number>>) => string;
  readonly onAuditNow: (projectId: string) => Promise<void>;
  readonly onConfirmCleanup: (auditId: string, workspacePaths: readonly string[]) => Promise<void>;
  readonly onDismiss: (auditId: string) => Promise<void>;
}

function parseItems(itemsJson: string): GcAuditItem[] {
  try {
    const parsed: unknown = JSON.parse(itemsJson);
    return Array.isArray(parsed) ? (parsed as GcAuditItem[]) : [];
  } catch {
    return [];
  }
}

export function GcAuditCard({
  audit,
  projectName,
  t,
  onAuditNow,
  onConfirmCleanup,
  onDismiss,
}: GcAuditCardProps) {
  const items = useMemo(() => parseItems(audit.itemsJson), [audit.itemsJson]);
  const safePaths = useMemo(
    () => items.filter((item) => item.bucket === 'safe_to_remove' && !item.removed).map((item) => item.path),
    [items],
  );
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set(safePaths));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeSelected = [...selected].filter((p) => safePaths.includes(p));
  const isPending = audit.status === 'pending_confirm';

  const togglePath = (path: string, checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(path);
      else next.delete(path);
      return next;
    });
  };

  const handleConfirm = async () => {
    if (activeSelected.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirmCleanup(audit.auditId, activeSelected);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleReAudit = async () => {
    setBusy(true);
    setError(null);
    try {
      await onAuditNow(audit.projectId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDismiss = async () => {
    setBusy(true);
    setError(null);
    try {
      await onDismiss(audit.auditId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ta-gc-card" data-testid={`ta-gc-audit-${audit.auditId}`}>
      <div className="ta-gc-head">
        <div className="ta-gc-title-wrap">
          <strong>{formatTemplate(t('fleet.gcCardTitle'), { project: projectName })}</strong>
          <Tag tone={isPending ? 'warning' : 'success'}>
            {isPending ? `${safePaths.length} ${t('fleet.gcSafe')}` : t('fleet.gcNoPending')}
          </Tag>
        </div>
        <div className="ta-chip-row">
          <Button
            variant="ghost"
            size="sm"
            icon={<IconRefreshOutlineRegular size={12} />}
            disabled={busy}
            onClick={() => void handleReAudit()}
          >
            {t('fleet.auditNowBtn')}
          </Button>
          {isPending && (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => void handleDismiss()}
            >
              {t('fleet.gcDismissBtn')}
            </Button>
          )}
        </div>
      </div>

      {(audit.dfBefore || audit.dfAfter) && (
        <div className="ta-gc-df mono-truncate">
          {audit.dfBefore && <span>df before: {audit.dfBefore}</span>}
          {audit.dfAfter && <span> · after: {audit.dfAfter}</span>}
        </div>
      )}

      {items.length === 0 ? (
        <div className="ta-empty-hint">{t('fleet.gcEmpty')}</div>
      ) : (
        <div className="ta-gc-list">
          {items.map((item) => {
            const selectable = isPending && item.bucket === 'safe_to_remove' && !item.removed;
            const checked = selectable && selected.has(item.path);
            const tagTone = item.removed
              ? 'neutral'
              : item.bucket === 'safe_to_remove'
                ? 'success'
                : item.bucket === 'active_protected'
                  ? 'info'
                  : 'warning';
            const tagLabel = item.removed
              ? t('fleet.gcRemoved')
              : item.bucket === 'safe_to_remove'
                ? t('fleet.gcSafe')
                : item.bucket === 'active_protected'
                  ? t('fleet.gcProtected')
                  : t('fleet.gcReview');
            return (
              <div
                key={item.path}
                className={`ta-gc-row ta-gc-bucket-${item.bucket}${item.removed ? ' ta-gc-removed' : ''}`}
                data-testid={`ta-gc-item-${item.branch ?? 'detached'}`}
              >
                <div className="ta-gc-row-check">
                  <Checkbox
                    checked={checked}
                    disabled={!selectable || busy}
                    label=""
                    title={item.branch ?? item.path}
                    onChange={(nextChecked) => togglePath(item.path, Boolean(nextChecked))}
                  />
                </div>
                <div className="ta-gc-row-main">
                  <div className="ta-gc-row-top">
                    <Tag tone={tagTone}>{tagLabel}</Tag>
                    <strong className="ta-mono-strong">{item.branch ?? 'detached'}</strong>
                    {item.headSha && <span className="ta-mono-muted">{item.headSha.slice(0, 7)}</span>}
                    {item.reasons.length > 0 && (
                      <span className="ta-gc-reasons">{item.reasons.join(' · ')}</span>
                    )}
                  </div>
                  <div className="ta-ws-path-ellipsis" title={item.path}>{item.path}</div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {error && <div className="ta-form-error">{error}</div>}

      {isPending && safePaths.length > 0 && (
        <div className="ta-gc-footer">
          <Button
            variant="primary"
            size="sm"
            data-testid={`ta-gc-confirm-${audit.auditId}`}
            icon={<IconTrashOutlineRegular size={12} />}
            disabled={busy || activeSelected.length === 0}
            onClick={() => void handleConfirm()}
          >
            {formatTemplate(t('fleet.gcConfirmBtn'), { count: activeSelected.length })}
          </Button>
        </div>
      )}
    </div>
  );
}
