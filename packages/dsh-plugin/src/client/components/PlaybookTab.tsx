import { useEffect, useMemo, useState } from 'react';
import {
  Button,
  IconChevronDownOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCopyOutlineRegular,
  IconPlusOutlineRegular,
  IconSearchOutlineRegular,
  IconSendOutlineRegular,
  MarkdownText,
  Tag,
  writeClipboard,
  type MarkdownLabels,
} from '@deepseek-ai/dsh-client-ui-primitives/client';
import type { PlaybookDetail, PlaybookListResult, PlaybookSummary } from '../../shared/api.ts';
import {
  buildPlaybookChatPrompt,
  derivePlanChecklistFromGraph,
  parseMermaidFlowchart,
  type ParsedMermaidNode,
} from '../../shared/playbook-mermaid.ts';
import type { TailAgentLocaleKey } from '../locales.ts';
import { formatTemplate } from '../utils.ts';
import { PlaybookFlowGraph } from './PlaybookFlowGraph.tsx';

const CATEGORY_ORDER = ['debug', 'build', 'understand', 'design', 'verify', 'autopilot'] as const;

interface PlaybookTabProps {
  readonly playbooks: PlaybookListResult | null;
  readonly playbookDetailByName: Readonly<Record<string, PlaybookDetail>>;
  readonly isGuest: boolean;
  readonly roomClosed: boolean;
  readonly t: (key: TailAgentLocaleKey, vars?: Readonly<Record<string, string | number>>) => string;
  readonly onLoadDetail: (name: string) => Promise<PlaybookDetail>;
  readonly onApplyAsNewTask: (input: {
    readonly title: string;
    readonly playbookName: string;
    readonly specMarkdown: string;
  }) => Promise<void>;
  readonly onInsertIntoChat: (promptText: string) => void;
  readonly onNotify: (text: string, tone?: 'success' | 'info' | 'warning' | 'error') => void;
}

function categoryLabelKey(cat: string): TailAgentLocaleKey | null {
  switch (cat) {
    case 'debug': return 'pb.cat.debug';
    case 'build': return 'pb.cat.build';
    case 'understand': return 'pb.cat.understand';
    case 'design': return 'pb.cat.design';
    case 'verify': return 'pb.cat.verify';
    case 'autopilot': return 'pb.cat.autopilot';
    default: return null;
  }
}

function isReadOnlyPlaybook(pb: Pick<PlaybookSummary, 'classification'>): boolean {
  return pb.classification.mutationMode === 'read-only';
}

export function PlaybookTab({
  playbooks,
  playbookDetailByName,
  isGuest,
  roomClosed,
  t,
  onLoadDetail,
  onApplyAsNewTask,
  onInsertIntoChat,
  onNotify,
}: PlaybookTabProps) {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<string>('all');
  const [navStack, setNavStack] = useState<readonly string[]>([]);
  const [focusedNodeId, setFocusedNodeId] = useState<string | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [docExpanded, setDocExpanded] = useState(false);
  const [applying, setApplying] = useState(false);

  const selectedName = navStack.at(-1) ?? null;
  const prevName = navStack.length >= 2 ? navStack[navStack.length - 2] ?? null : null;
  const selectedDetail = selectedName ? playbookDetailByName[selectedName] ?? null : null;

  const markdownLabels = useMemo<MarkdownLabels>(
    () => ({
      code: {
        copyLabel: t('common.copy'),
        copiedLabel: t('common.copied'),
        toolbarLabels: {
          codeLabel: t('msg.codeTitle'),
          wrapLabel: t('msg.codeWrap'),
          unwrapLabel: t('msg.codeUnwrap'),
        },
      },
      footnotes: t('msg.footnotes'),
    }),
    [t],
  );

  useEffect(() => {
    if (!selectedName) return;
    setFocusedNodeId(null);
    setDocExpanded(false);
    if (playbookDetailByName[selectedName]) return;
    let cancelled = false;
    setLoadingDetail(true);
    void onLoadDetail(selectedName)
      .catch((err) => {
        if (!cancelled) {
          onNotify(err instanceof Error ? err.message : String(err), 'error');
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedName, playbookDetailByName, onLoadDetail, onNotify]);

  const allItems = playbooks?.playbooks ?? [];
  const availableSlugs = useMemo(() => allItems.map((p) => p.name), [allItems]);

  const categoryCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const pb of allItems) {
      counts.set(pb.category, (counts.get(pb.category) ?? 0) + 1);
    }
    return counts;
  }, [allItems]);

  const visibleCategories = useMemo(() => {
    const extras = [...categoryCounts.keys()].filter(
      (c) => !(CATEGORY_ORDER as readonly string[]).includes(c),
    );
    return [...CATEGORY_ORDER, ...extras].filter((c) => (categoryCounts.get(c) ?? 0) > 0);
  }, [categoryCounts]);

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allItems.filter((pb) => {
      if (category !== 'all' && pb.category !== category) return false;
      if (!q) return true;
      return (
        pb.name.toLowerCase().includes(q) ||
        pb.title.toLowerCase().includes(q) ||
        pb.summary.toLowerCase().includes(q) ||
        pb.category.toLowerCase().includes(q)
      );
    });
  }, [allItems, category, query]);

  const parsedGraph = useMemo(() => {
    if (!selectedDetail?.mermaid) return null;
    return parseMermaidFlowchart(selectedDetail.mermaid);
  }, [selectedDetail?.mermaid]);

  const focusedNode: ParsedMermaidNode | null = useMemo(() => {
    if (!parsedGraph || !focusedNodeId) return null;
    return parsedGraph.nodes.find((n) => n.id === focusedNodeId) ?? null;
  }, [parsedGraph, focusedNodeId]);

  const openPlaybook = (name: string) => {
    setNavStack([name]);
  };

  const handleJumpSubroutine = (slug: string) => {
    if (slug === selectedName) return;
    setNavStack((prev) => [...prev, slug]);
    onNotify(formatTemplate(t('pb.subroutineJumpToast'), { name: slug }), 'info');
  };

  const handleBack = () => {
    setNavStack((prev) => prev.slice(0, -1));
  };

  const handleApplyAsNewTask = async () => {
    if (!selectedDetail) return;
    setApplying(true);
    try {
      const checklist = parsedGraph ? derivePlanChecklistFromGraph(parsedGraph) : [];
      const planLines = checklist.length > 0
        ? checklist.map((item) => `- [ ] ${item}`)
        : ['- [ ] 明确目标与验收标准', '- [ ] 执行核心改动或调研', '- [ ] 验证结果并整理结论'];
      const sections: string[] = [
        '## Goal',
        selectedDetail.summary || `按 ${selectedDetail.title} (${selectedDetail.name}) 推进任务。`,
        '',
        '## Playbook',
        `- ${selectedDetail.name} (${selectedDetail.title})`,
      ];
      if (focusedNode) {
        sections.push('', '## 当前阶段定位', `- 从节点「${focusedNode.label}」切入执行`);
      }
      sections.push('', '## Plan', ...planLines);
      await onApplyAsNewTask({
        title: focusedNode ? `${selectedDetail.title} · ${focusedNode.label.slice(0, 48)}` : `${selectedDetail.title} 任务`,
        playbookName: selectedDetail.name,
        specMarkdown: sections.join('\n'),
      });
      onNotify(formatTemplate(t('pb.appliedTaskToast'), { name: selectedDetail.name }), 'success');
    } finally {
      setApplying(false);
    }
  };

  const handleInsertChat = () => {
    if (!selectedDetail) return;
    const prompt = buildPlaybookChatPrompt(selectedDetail, focusedNode, parsedGraph);
    onInsertIntoChat(prompt);
    onNotify(t('pb.insertedChatToast'), 'info');
  };

  if (!playbooks) {
    return <div className="ta-empty-hint">{t('common.loading')}</div>;
  }

  if (!playbooks.available && allItems.length === 0) {
    return <div className="ta-inline-hint-banner">{t('pb.unavailable')}</div>;
  }

  // Stage 2: Interactive Control-Flow Graph Explorer
  if (selectedName) {
    const summaryFallback = allItems.find((p) => p.name === selectedName);
    const activeMeta = selectedDetail ?? summaryFallback ?? null;
    const ro = activeMeta ? isReadOnlyPlaybook(activeMeta) : true;

    return (
      <div className="ta-pb-tab ta-pb-stage2" data-testid="ta-playbook-stage2">
        <div className="ta-pb-stage2-head">
          <button
            type="button"
            className="ta-pb-back-btn"
            data-testid="ta-pb-back-btn"
            onClick={handleBack}
          >
            <IconChevronLeftOutlineRegular size={13} />
            <span>{prevName ? formatTemplate(t('pb.backToPrev'), { name: prevName }) : t('pb.backToList')}</span>
          </button>
          {activeMeta && (
            <div className="ta-pb-stage2-meta">
              <div className="ta-pb-stage2-title">
                <strong>{activeMeta.title}</strong>
                <span className="ta-mono-muted">{activeMeta.name}</span>
              </div>
              <div className="ta-chip-row">
                <Tag tone="neutral">{activeMeta.category}</Tag>
                <Tag tone={ro ? 'info' : 'warning'}>
                  {ro ? t('pb.badgeReadOnly') : t('pb.badgeWrite')}
                </Tag>
              </div>
            </div>
          )}
        </div>

        {loadingDetail && !selectedDetail ? (
          <div className="ta-empty-hint">{t('common.loading')}</div>
        ) : (
          <>
            {parsedGraph && (
              <PlaybookFlowGraph
                graph={parsedGraph}
                availableSlugs={availableSlugs}
                focusedNodeId={focusedNodeId}
                t={t}
                onToggleFocusNode={(node) =>
                  setFocusedNodeId((cur) => (cur === node.id ? null : node.id))
                }
                onJumpSubroutine={handleJumpSubroutine}
              />
            )}

            {focusedNode && (
              <div className="ta-pb-focus-bar" data-testid="ta-pb-focus-bar">
                <span className="ta-pb-focus-text">
                  {formatTemplate(t('pb.focusLabel'), { label: focusedNode.label })}
                </span>
                <button
                  type="button"
                  className="ta-mini-btn"
                  data-testid="ta-pb-focus-clear"
                  onClick={() => setFocusedNodeId(null)}
                >
                  {t('pb.focusClear')}
                </button>
              </div>
            )}

            <div className="ta-pb-actions-row">
              <Button
                variant="primary"
                size="sm"
                data-testid="ta-pb-apply-task-btn"
                icon={<IconPlusOutlineRegular size={12} />}
                disabled={!selectedDetail || isGuest || roomClosed || applying}
                onClick={() => void handleApplyAsNewTask().catch(() => {})}
              >
                {t('pb.applyNewTask')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                data-testid="ta-pb-insert-chat-btn"
                icon={<IconSendOutlineRegular size={12} />}
                disabled={!selectedDetail || roomClosed}
                onClick={handleInsertChat}
              >
                {t('pb.insertComposer')}
              </Button>
            </div>

            {selectedDetail && (
              <div className="ta-pb-doc-section">
                <div className="ta-pb-doc-head">
                  <button
                    type="button"
                    className="ta-pb-doc-toggle"
                    data-testid="ta-pb-doc-toggle"
                    onClick={() => setDocExpanded((v) => !v)}
                  >
                    {docExpanded ? <IconChevronDownOutlineRegular size={12} /> : <IconChevronRightOutlineRegular size={12} />}
                    <span>{t('pb.viewFullDoc')}</span>
                  </button>
                  <button
                    type="button"
                    className="ta-mini-btn"
                    data-testid="ta-pb-copy-md-btn"
                    onClick={() => {
                      void writeClipboard(selectedDetail.markdown).then((ok) => {
                        if (ok) onNotify(t('toast.copied'), 'success');
                      });
                    }}
                  >
                    <IconCopyOutlineRegular size={11} />
                    <span>{t('pb.copyMarkdown')}</span>
                  </button>
                </div>
                {docExpanded && (
                  <div className="ta-pb-doc-body" data-testid="ta-pb-doc-body">
                    <MarkdownText text={selectedDetail.markdown} labels={markdownLabels} />
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    );
  }

  // Stage 1: Categorized Playbook List
  return (
    <div className="ta-pb-tab" data-testid="ta-playbook-stage1">
      <div className="ta-pb-search-row">
        <IconSearchOutlineRegular size={13} />
        <input
          type="search"
          className="ta-pb-search-input"
          data-testid="ta-playbook-search"
          value={query}
          placeholder={t('pb.searchPlaceholder')}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      <div className="ta-pb-cat-pills" role="tablist" aria-label="Playbook categories">
        <button
          type="button"
          role="tab"
          aria-selected={category === 'all'}
          data-testid="ta-playbook-cat-all"
          className={`ta-pb-cat-pill${category === 'all' ? ' ta-active' : ''}`}
          onClick={() => setCategory('all')}
        >
          <span>{t('pb.catAll')}</span>
          <span className="ta-pb-cat-count">{allItems.length}</span>
        </button>
        {visibleCategories.map((cat) => {
          const labelKey = categoryLabelKey(cat);
          const count = categoryCounts.get(cat) ?? 0;
          return (
            <button
              key={cat}
              type="button"
              role="tab"
              aria-selected={category === cat}
              data-testid={`ta-playbook-cat-${cat}`}
              className={`ta-pb-cat-pill${category === cat ? ' ta-active' : ''}`}
              onClick={() => setCategory(cat)}
            >
              <span>{labelKey ? t(labelKey) : cat}</span>
              <span className="ta-pb-cat-count">{count}</span>
            </button>
          );
        })}
      </div>

      {filteredItems.length === 0 ? (
        <div className="ta-empty-hint">{t('pb.emptyMatch')}</div>
      ) : (
        <div className="ta-pb-card-list">
          {filteredItems.map((pb) => {
            const ro = isReadOnlyPlaybook(pb);
            return (
              <button
                key={pb.name}
                type="button"
                data-testid={`ta-playbook-card-${pb.name}`}
                className="ta-pb-card"
                onClick={() => openPlaybook(pb.name)}
              >
                <div className="ta-pb-card-head">
                  <span className="ta-pb-card-titles">
                    <strong>{pb.title}</strong>
                    <span className="ta-mono-muted">{pb.name}</span>
                  </span>
                  <Tag tone={ro ? 'info' : 'warning'}>
                    {ro ? t('pb.badgeReadOnly') : t('pb.badgeWrite')}
                  </Tag>
                </div>
                <div className="ta-pb-card-summary">{pb.summary}</div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
