import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import {
  Button,
  IconChevronLeftOutlineRegular,
  MarkdownText,
  Tag,
  type MarkdownLabels,
} from '@deepseek-ai/dsh-client-ui-primitives/client';
import type { PlaybookDetail } from '../../shared/api.ts';
import {
  parseMermaidFlowchart,
  type ParsedMermaidGraph,
  type ParsedMermaidNode,
} from '../../shared/playbook-mermaid.ts';
import {
  buildSlashCommandPreview,
  getCloseCallsForSkill,
  getPlaybookGroups,
  getPlaybooksForSkill,
  getSkillGroups,
  getSkillSlotDef,
  getSlashSkillById,
  matchSlashCatalog,
  SLASH_SKILLS,
  type CloseCallItem,
  type SlashMatchHit,
  type SlashMode,
  type SlashPlaybookEntry,
  type SlashSkillEntry,
} from '../../shared/slash-catalog.ts';
import type { TailAgentLocaleKey } from '../locales.ts';
import { formatTemplate } from '../utils.ts';
import { PlaybookFlowGraph } from './PlaybookFlowGraph.tsx';

export interface SlashPaletteHandle {
  stepSelection: (delta: 1 | -1) => void;
  toggleMode: () => void;
  confirmInsert: () => void;
  close: () => void;
}

export interface SlashCommandPaletteProps {
  readonly open: boolean;
  readonly anchorRef: RefObject<HTMLElement | null>;
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly preSlashText: string;
  readonly postSlashQuery: string;
  readonly playbooks: readonly SlashPlaybookEntry[];
  readonly playbookDetailByName: Readonly<Record<string, PlaybookDetail>>;
  readonly playbookUsage: Readonly<Record<string, number>>;
  readonly isGuest: boolean;
  readonly roomClosed: boolean;
  readonly locale: 'zh' | 'en';
  readonly t: (key: TailAgentLocaleKey, vars?: Readonly<Record<string, string | number>>) => string;
  readonly onLoadPlaybookDetail: (name: string) => Promise<PlaybookDetail>;
  readonly onRecordPlaybookUsage: (name: string) => void;
  readonly onInsertCommand: (command: string) => void;
  readonly onDraftTask: (input: {
    readonly playbook: SlashPlaybookEntry;
    readonly attachedSkills: readonly string[];
    readonly focusedNode: ParsedMermaidNode | null;
    readonly graph: ParsedMermaidGraph | null;
    readonly goalText: string;
  }) => Promise<void>;
  readonly onClose: () => void;
}

interface FloatingRect {
  readonly left: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

const DEFAULT_PLAYBOOK_SLUG = 'feature';
const DEFAULT_SKILL_ID = 'blast-radius';

function compactLabel(text: string): string {
  const single = text.replace(/\s+/g, ' ').trim();
  return single.length > 26 ? `${single.slice(0, 25)}…` : single;
}

function isReadOnly(pb: SlashPlaybookEntry): boolean {
  return pb.classification.mutationMode === 'read-only';
}

export const SlashCommandPalette = forwardRef<SlashPaletteHandle, SlashCommandPaletteProps>(
  function SlashCommandPalette(
    {
      open,
      anchorRef,
      containerRef,
      preSlashText,
      postSlashQuery,
      playbooks,
      playbookDetailByName,
      playbookUsage,
      isGuest,
      roomClosed,
      locale,
      t,
      onLoadPlaybookDetail,
      onRecordPlaybookUsage,
      onInsertCommand,
      onDraftTask,
      onClose,
    },
    ref,
  ) {
    const paletteRef = useRef<HTMLDivElement>(null);
    const leftListRef = useRef<HTMLDivElement>(null);
    const pointerMovedRef = useRef(true);
    const lastAutoQueryRef = useRef<string | null>(null);
    const wasOpenRef = useRef(false);

    const [rect, setRect] = useState<FloatingRect>({ left: 16, bottom: 72, width: 820, height: 500 });
    const [mode, setMode] = useState<SlashMode>('playbook');
    const [modePinnedByUser, setModePinnedByUser] = useState(false);
    const [selectedPlaybookSlug, setSelectedPlaybookSlug] = useState<string>(DEFAULT_PLAYBOOK_SLUG);
    const [subroutineStack, setSubroutineStack] = useState<readonly string[]>([DEFAULT_PLAYBOOK_SLUG]);
    const [selectedSkillId, setSelectedSkillId] = useState<string>(DEFAULT_SKILL_ID);
    const [focusedNodeId, setFocusedNodeId] = useState<string | null>(null);
    const [attachedSkills, setAttachedSkills] = useState<readonly string[]>([]);
    const [showRawDoc, setShowRawDoc] = useState(false);
    const [loadingDoc, setLoadingDoc] = useState(false);
    const [docError, setDocError] = useState<string | null>(null);
    const [zoomMode, setZoomMode] = useState<'fit' | 'manual'>('fit');
    const [manualZoom, setManualZoom] = useState(0.92);
    const [currentScale, setCurrentScale] = useState(0.92);
    const [drafting, setDrafting] = useState(false);

    const playbookGroups = useMemo(() => getPlaybookGroups(playbooks), [playbooks]);
    const skillGroups = useMemo(() => getSkillGroups(), []);
    const availableSlugs = useMemo(() => playbooks.map((p) => p.slug), [playbooks]);

    const flatPlaybookSlugs = useMemo(
      () => playbookGroups.flatMap((g) => g.playbooks.map((p) => p.slug)),
      [playbookGroups],
    );
    const flatSkillIds = useMemo(
      () => skillGroups.flatMap((g) => g.skills.map((s) => s.id)),
      [skillGroups],
    );

    const playbookBySlug = useMemo(
      () => new Map(playbooks.map((p) => [p.slug, p])),
      [playbooks],
    );

    const matchResult = useMemo(
      () =>
        matchSlashCatalog({
          preSlashText,
          postSlashQuery,
          playbooks,
          usage: playbookUsage,
        }),
      [preSlashText, postSlashQuery, playbooks, playbookUsage],
    );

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

    const scrollActiveRowIntoView = useCallback((targetMode: SlashMode, targetId: string) => {
      requestAnimationFrame(() => {
        const listEl = leftListRef.current;
        if (!listEl) return;
        const selector = `[data-testid="ta-slash-item-${targetMode}-${CSS.escape(targetId)}"]`;
        const row = listEl.querySelector(selector);
        if (row && typeof row.scrollIntoView === 'function') {
          row.scrollIntoView({ block: 'nearest' });
        }
      });
    }, []);

    // Measure floating position relative to composer card so right task board stays unobstructed.
    const updatePosition = useCallback(() => {
      const anchor = anchorRef.current;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const pad = 16;
      const width = Math.min(820, Math.max(300, vw - pad * 2));
      if (!anchor) {
        setRect({
          left: Math.max(pad, Math.round((vw - width) / 2)),
          bottom: 76,
          width,
          height: Math.min(500, Math.max(300, vh - 140)),
        });
        return;
      }
      const r = anchor.getBoundingClientRect();
      let left = r.left;
      if (left + width > r.right) {
        left = Math.max(pad, r.right - width);
      }
      left = Math.max(pad, Math.min(left, vw - width - pad));
      const bottom = Math.max(16, vh - r.top + 8);
      const height = Math.min(500, Math.max(300, r.top - 56));
      setRect({
        left: Math.round(left),
        bottom: Math.round(bottom),
        width: Math.round(width),
        height: Math.round(height),
      });
    }, [anchorRef]);

    useLayoutEffect(() => {
      if (!open) return;
      updatePosition();
      const onResize = () => updatePosition();
      window.addEventListener('resize', onResize);
      window.addEventListener('scroll', onResize, true);
      return () => {
        window.removeEventListener('resize', onResize);
        window.removeEventListener('scroll', onResize, true);
      };
    }, [open, updatePosition]);

    // Reset ephemeral UI state on fresh open.
    useEffect(() => {
      if (open && !wasOpenRef.current) {
        wasOpenRef.current = true;
        setModePinnedByUser(false);
        setAttachedSkills([]);
        setFocusedNodeId(null);
        setShowRawDoc(false);
        setDocError(null);
        setZoomMode('fit');
        lastAutoQueryRef.current = null;
        if (!matchResult.hasQuery) {
          const initialSlug = playbookBySlug.has(DEFAULT_PLAYBOOK_SLUG)
            ? DEFAULT_PLAYBOOK_SLUG
            : (flatPlaybookSlugs[0] ?? DEFAULT_PLAYBOOK_SLUG);
          setMode('playbook');
          setSelectedPlaybookSlug(initialSlug);
          setSubroutineStack([initialSlug]);
          scrollActiveRowIntoView('playbook', initialSlug);
        }
      } else if (!open && wasOpenRef.current) {
        wasOpenRef.current = false;
        lastAutoQueryRef.current = null;
      }
    }, [open, matchResult.hasQuery, playbookBySlug, flatPlaybookSlugs, scrollActiveRowIntoView]);

    // Auto-select top match when query changes (without reordering the fixed left list).
    useEffect(() => {
      if (!open) return;
      if (!matchResult.hasQuery || matchResult.topMatches.length === 0) return;
      if (lastAutoQueryRef.current === matchResult.queryText) return;
      lastAutoQueryRef.current = matchResult.queryText;

      const top = matchResult.topMatches[0]!;
      const nextMode: SlashMode = modePinnedByUser ? mode : top.kind;
      if (!modePinnedByUser && top.kind !== mode) {
        setMode(top.kind);
      }

      if (nextMode === 'playbook') {
        const pbHit = matchResult.topMatches.find((h) => h.kind === 'playbook');
        if (pbHit && playbookBySlug.has(pbHit.id)) {
          setSelectedPlaybookSlug(pbHit.id);
          setSubroutineStack([pbHit.id]);
          setFocusedNodeId(null);
          setAttachedSkills([]);
          setShowRawDoc(false);
          setZoomMode('fit');
          scrollActiveRowIntoView('playbook', pbHit.id);
        }
      } else {
        const skHit = matchResult.topMatches.find((h) => h.kind === 'skill');
        if (skHit && getSlashSkillById(skHit.id)) {
          setSelectedSkillId(skHit.id);
          scrollActiveRowIntoView('skill', skHit.id);
        }
      }
    }, [open, matchResult, mode, modePinnedByUser, playbookBySlug, scrollActiveRowIntoView]);

    // Close immediately on outside click.
    useEffect(() => {
      if (!open) return;
      const onPointerDown = (e: MouseEvent) => {
        const target = e.target;
        if (!(target instanceof Node)) return;
        if (paletteRef.current?.contains(target)) return;
        if (containerRef.current?.contains(target)) return;
        onClose();
      };
      document.addEventListener('mousedown', onPointerDown);
      return () => document.removeEventListener('mousedown', onPointerDown);
    }, [open, containerRef, onClose]);

    const activePlaybookSlug = subroutineStack.at(-1) ?? selectedPlaybookSlug;
    const prevPlaybookSlug = subroutineStack.length >= 2 ? subroutineStack[subroutineStack.length - 2] ?? null : null;
    const activePlaybook: SlashPlaybookEntry | null =
      playbookBySlug.get(activePlaybookSlug) ?? playbookBySlug.get(selectedPlaybookSlug) ?? playbooks[0] ?? null;
    const activeDetail: PlaybookDetail | null = activePlaybook
      ? (playbookDetailByName[activePlaybook.slug] ?? null)
      : null;

    const activeSkill: SlashSkillEntry =
      getSlashSkillById(selectedSkillId) ?? SLASH_SKILLS[0]!;

    const parsedGraph = useMemo<ParsedMermaidGraph | null>(() => {
      if (!activePlaybook) return null;
      const source = activeDetail?.mermaid?.trim() || activePlaybook.mermaid.trim();
      if (!source) return null;
      return parseMermaidFlowchart(source);
    }, [activePlaybook, activeDetail?.mermaid]);

    const focusedNode = useMemo<ParsedMermaidNode | null>(() => {
      if (!parsedGraph || !focusedNodeId) return null;
      return parsedGraph.nodes.find((n) => n.id === focusedNodeId) ?? null;
    }, [parsedGraph, focusedNodeId]);

    const attachedSkillSet = useMemo(() => new Set(attachedSkills), [attachedSkills]);

    // Lazy-load raw Playbook Markdown only when user explicitly clicks `原文`.
    useEffect(() => {
      if (!open || mode !== 'playbook' || !showRawDoc || !activePlaybook) return;
      if (playbookDetailByName[activePlaybook.slug]) {
        setDocError(null);
        return;
      }
      let cancelled = false;
      setLoadingDoc(true);
      setDocError(null);
      void onLoadPlaybookDetail(activePlaybook.slug)
        .catch((err) => {
          if (!cancelled) {
            setDocError(err instanceof Error ? err.message : String(err));
          }
        })
        .finally(() => {
          if (!cancelled) setLoadingDoc(false);
        });
      return () => {
        cancelled = true;
      };
    }, [open, mode, showRawDoc, activePlaybook, playbookDetailByName, onLoadPlaybookDetail]);

    const selectPlaybook = useCallback(
      (slug: string, options?: { readonly scroll?: boolean }) => {
        if (!playbookBySlug.has(slug)) return;
        setMode('playbook');
        setSelectedPlaybookSlug(slug);
        setSubroutineStack([slug]);
        setFocusedNodeId(null);
        setAttachedSkills([]);
        setShowRawDoc(false);
        setDocError(null);
        setZoomMode('fit');
        if (options?.scroll) scrollActiveRowIntoView('playbook', slug);
      },
      [playbookBySlug, scrollActiveRowIntoView],
    );

    const selectSkill = useCallback(
      (skillId: string, options?: { readonly scroll?: boolean }) => {
        if (!getSlashSkillById(skillId)) return;
        setMode('skill');
        setSelectedSkillId(skillId);
        if (options?.scroll) scrollActiveRowIntoView('skill', skillId);
      },
      [scrollActiveRowIntoView],
    );

    const handleJumpSubroutine = useCallback((slug: string) => {
      if (!playbookBySlug.has(slug)) return;
      setSubroutineStack((prev) => (prev.at(-1) === slug ? prev : [...prev, slug]));
      setFocusedNodeId(null);
      setAttachedSkills([]);
      setShowRawDoc(false);
      setDocError(null);
      setZoomMode('fit');
    }, [playbookBySlug]);

    const handleBackSubroutine = useCallback(() => {
      setSubroutineStack((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev));
      setFocusedNodeId(null);
      setAttachedSkills([]);
      setShowRawDoc(false);
      setDocError(null);
      setZoomMode('fit');
    }, []);

    const handleToggleSkill = useCallback((skillId: string) => {
      setAttachedSkills((prev) =>
        prev.includes(skillId) ? prev.filter((id) => id !== skillId) : [...prev, skillId],
      );
    }, []);

    const handleMatchChipClick = useCallback((hit: SlashMatchHit) => {
      setModePinnedByUser(true);
      if (hit.kind === 'playbook') {
        selectPlaybook(hit.id, { scroll: true });
      } else {
        selectSkill(hit.id, { scroll: true });
      }
    }, [selectPlaybook, selectSkill]);

    const handleCloseCallClick = useCallback((item: CloseCallItem) => {
      if (item.targetKind === 'skill') {
        selectSkill(item.targetId, { scroll: true });
      } else if (item.targetKind === 'playbook') {
        setModePinnedByUser(true);
        selectPlaybook(item.targetId, { scroll: true });
      }
    }, [selectPlaybook, selectSkill]);

    const previewText = useMemo(() => {
      if (mode === 'playbook' && activePlaybook) {
        return buildSlashCommandPreview({
          mode: 'playbook',
          playbook: activePlaybook,
          attachedSkills,
          focusedNode,
          locale,
        });
      }
      return buildSlashCommandPreview({
        mode: 'skill',
        skill: activeSkill,
      });
    }, [mode, activePlaybook, attachedSkills, focusedNode, locale, activeSkill]);

    const skillCloseCalls = useMemo(
      () => getCloseCallsForSkill(activeSkill.id),
      [activeSkill.id],
    );
    const skillBacklinks = useMemo(
      () => getPlaybooksForSkill(activeSkill.id, playbooks),
      [activeSkill.id, playbooks],
    );
    const activeSkillSlotDef = getSkillSlotDef(activeSkill.slotId);

    const draftTargetPlaybook = useMemo<SlashPlaybookEntry | null>(() => {
      if (mode === 'playbook') return activePlaybook;
      if (activeSkill.playbookLink) {
        return playbookBySlug.get(activeSkill.playbookLink) ?? null;
      }
      return skillBacklinks[0] ?? null;
    }, [mode, activePlaybook, activeSkill.playbookLink, playbookBySlug, skillBacklinks]);

    const stepSelection = useCallback((delta: 1 | -1) => {
      pointerMovedRef.current = false;
      if (mode === 'playbook') {
        if (flatPlaybookSlugs.length === 0) return;
        const curIdx = flatPlaybookSlugs.indexOf(selectedPlaybookSlug);
        const nextIdx = curIdx === -1
          ? 0
          : (curIdx + delta + flatPlaybookSlugs.length) % flatPlaybookSlugs.length;
        const nextSlug = flatPlaybookSlugs[nextIdx]!;
        setSelectedPlaybookSlug(nextSlug);
        setSubroutineStack([nextSlug]);
        setFocusedNodeId(null);
        setAttachedSkills([]);
        setShowRawDoc(false);
        setDocError(null);
        setZoomMode('fit');
        scrollActiveRowIntoView('playbook', nextSlug);
      } else {
        if (flatSkillIds.length === 0) return;
        const curIdx = flatSkillIds.indexOf(selectedSkillId);
        const nextIdx = curIdx === -1
          ? 0
          : (curIdx + delta + flatSkillIds.length) % flatSkillIds.length;
        const nextId = flatSkillIds[nextIdx]!;
        setSelectedSkillId(nextId);
        scrollActiveRowIntoView('skill', nextId);
      }
    }, [mode, flatPlaybookSlugs, selectedPlaybookSlug, flatSkillIds, selectedSkillId, scrollActiveRowIntoView]);

    const toggleMode = useCallback(() => {
      setModePinnedByUser(true);
      setMode((cur) => {
        const next: SlashMode = cur === 'playbook' ? 'skill' : 'playbook';
        scrollActiveRowIntoView(next, next === 'playbook' ? selectedPlaybookSlug : selectedSkillId);
        return next;
      });
    }, [scrollActiveRowIntoView, selectedPlaybookSlug, selectedSkillId]);

    const confirmInsert = useCallback(() => {
      if (mode === 'playbook' && activePlaybook) {
        onRecordPlaybookUsage(activePlaybook.slug);
      } else {
        onRecordPlaybookUsage(activeSkill.id);
      }
      onInsertCommand(previewText);
    }, [mode, activePlaybook, activeSkill.id, onRecordPlaybookUsage, onInsertCommand, previewText]);

    const handleDraftTask = useCallback(async () => {
      if (!draftTargetPlaybook || isGuest || roomClosed || drafting) return;
      setDrafting(true);
      try {
        const skillsToAttach = mode === 'skill'
          ? [activeSkill.id]
          : attachedSkills;
        const targetGraph = mode === 'playbook'
          ? parsedGraph
          : (draftTargetPlaybook.mermaid ? parseMermaidFlowchart(draftTargetPlaybook.mermaid) : null);
        await onDraftTask({
          playbook: draftTargetPlaybook,
          attachedSkills: skillsToAttach,
          focusedNode: mode === 'playbook' ? focusedNode : null,
          graph: targetGraph,
          goalText: preSlashText.trim(),
        });
        onRecordPlaybookUsage(draftTargetPlaybook.slug);
        onClose();
      } catch {
        // Error toast already shown by caller.
      } finally {
        setDrafting(false);
      }
    }, [
      draftTargetPlaybook,
      isGuest,
      roomClosed,
      drafting,
      mode,
      activeSkill.id,
      attachedSkills,
      parsedGraph,
      focusedNode,
      preSlashText,
      onDraftTask,
      onRecordPlaybookUsage,
      onClose,
    ]);

    useImperativeHandle(
      ref,
      () => ({
        stepSelection,
        toggleMode,
        confirmInsert,
        close: onClose,
      }),
      [stepSelection, toggleMode, confirmInsert, onClose],
    );

    if (!open) return null;

    const playbookMatchActive = matchResult.hasQuery && matchResult.matchedPlaybookIds.size > 0;
    const skillMatchActive = matchResult.hasQuery && matchResult.matchedSkillIds.size > 0;

    const stepZoom = (delta: number) => {
      const next = Math.max(0.45, Math.min(1.45, +(currentScale + delta).toFixed(2)));
      setZoomMode('manual');
      setManualZoom(next);
    };

    return (
      <div
        ref={paletteRef}
        className="ta-slash-palette"
        data-testid="ta-slash-palette"
        role="dialog"
        aria-label={t('slash.dialogAria')}
        style={{
          left: rect.left,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
        }}
        onMouseMove={() => {
          pointerMovedRef.current = true;
        }}
      >
        {matchResult.hasQuery && matchResult.topMatches.length > 0 && (
          <div className="ta-slash-match-bar" data-testid="ta-slash-match-bar">
            <span className="ta-slash-match-prefix">{t('slash.matchPrefix')}</span>
            <div className="ta-slash-match-chips">
              {matchResult.topMatches.map((hit, idx) => {
                const isSelected =
                  (hit.kind === 'playbook' && mode === 'playbook' && selectedPlaybookSlug === hit.id) ||
                  (hit.kind === 'skill' && mode === 'skill' && selectedSkillId === hit.id);
                return (
                  <button
                    key={`${hit.kind}-${hit.id}`}
                    type="button"
                    data-testid={`ta-slash-match-chip-${hit.kind}-${hit.id}`}
                    className={`ta-slash-match-chip${isSelected ? ' ta-selected' : ''}`}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => handleMatchChipClick(hit)}
                  >
                    <span className="ta-slash-match-dot" aria-hidden="true" />
                    <span className="ta-slash-match-code">{hit.displayLabel}</span>
                    <span className="ta-slash-match-title">{locale === 'en' ? hit.titleEn : hit.titleZh}</span>
                    {idx < matchResult.topMatches.length - 1 && (
                      <span className="sr-only"> · </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="ta-slash-body">
          {/* Left Pane: Permanent Fixed-Order Spatial Memory Anchors */}
          <div className="ta-slash-left">
            <div className="ta-slash-mode-bar">
              <div className="ta-slash-mode-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'playbook'}
                  data-testid="ta-slash-mode-playbook"
                  className={`ta-slash-mode-tab${mode === 'playbook' ? ' ta-active' : ''}`}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setModePinnedByUser(true);
                    setMode('playbook');
                    scrollActiveRowIntoView('playbook', selectedPlaybookSlug);
                  }}
                >
                  {formatTemplate(t('slash.tabPlaybooks'), { count: playbooks.length })}
                  {matchResult.matchedPlaybookIds.size > 0 && (
                    <span className="ta-slash-mode-dot" aria-hidden="true" />
                  )}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'skill'}
                  data-testid="ta-slash-mode-skill"
                  className={`ta-slash-mode-tab${mode === 'skill' ? ' ta-active' : ''}`}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setModePinnedByUser(true);
                    setMode('skill');
                    scrollActiveRowIntoView('skill', selectedSkillId);
                  }}
                >
                  {formatTemplate(t('slash.tabSkills'), { count: SLASH_SKILLS.length })}
                  {matchResult.matchedSkillIds.size > 0 && (
                    <span className="ta-slash-mode-dot" aria-hidden="true" />
                  )}
                </button>
              </div>
              <span className="ta-slash-tab-kbd" title={t('slash.tabHint')}>Tab</span>
            </div>

            <div className="ta-slash-left-list" ref={leftListRef} data-testid="ta-slash-left-list">
              {mode === 'playbook'
                ? playbookGroups.map((group) => (
                    <div key={group.id} className="ta-slash-group" data-testid={`ta-slash-group-playbook-${group.id}`}>
                      <div className="ta-slash-group-title">
                        <span>{locale === 'en' ? group.titleEn : group.titleZh}</span>
                        <span className="ta-slash-group-count">{group.playbooks.length}</span>
                      </div>
                      {group.playbooks.map((pb) => {
                        const isActive = selectedPlaybookSlug === pb.slug;
                        const isMatched = matchResult.hasQuery && matchResult.matchedPlaybookIds.has(pb.slug);
                        const isDimmed = playbookMatchActive && !isMatched && !isActive;
                        return (
                          <button
                            key={pb.slug}
                            type="button"
                            data-testid={`ta-slash-item-playbook-${pb.slug}`}
                            data-matched={isMatched ? '1' : '0'}
                            data-dimmed={isDimmed ? '1' : '0'}
                            className={[
                              'ta-slash-row',
                              isActive ? 'ta-slash-row-active' : '',
                              isMatched ? 'ta-slash-row-matched' : '',
                              isDimmed ? 'ta-slash-row-dimmed' : '',
                            ].filter(Boolean).join(' ')}
                            onMouseDown={(e) => e.preventDefault()}
                            onMouseEnter={() => {
                              if (!pointerMovedRef.current) return;
                              if (selectedPlaybookSlug !== pb.slug) {
                                selectPlaybook(pb.slug);
                              }
                            }}
                            onClick={() => selectPlaybook(pb.slug)}
                          >
                            <span className="ta-slash-row-main">
                              {isMatched && <span className="ta-slash-match-dot" aria-hidden="true" />}
                              <span className="ta-slash-row-title">{locale === 'en' ? pb.titleEn : pb.titleZh}</span>
                            </span>
                            <span className="ta-slash-row-slug">{pb.slug}</span>
                          </button>
                        );
                      })}
                    </div>
                  ))
                : skillGroups.map((group) => (
                    <div
                      key={group.id}
                      className={`ta-slash-group${group.quiet ? ' ta-slash-group-quiet' : ''}`}
                      data-testid={`ta-slash-group-skill-${group.id}`}
                    >
                      <div className="ta-slash-group-title">
                        <span>{locale === 'en' ? group.titleEn : group.titleZh}</span>
                        <span className="ta-slash-group-count">{group.skills.length}</span>
                      </div>
                      {group.skills.map((skill) => {
                        const isActive = selectedSkillId === skill.id;
                        const isMatched = matchResult.hasQuery && matchResult.matchedSkillIds.has(skill.id);
                        const isDimmed = skillMatchActive && !isMatched && !isActive;
                        return (
                          <button
                            key={skill.id}
                            type="button"
                            data-testid={`ta-slash-item-skill-${skill.id}`}
                            data-matched={isMatched ? '1' : '0'}
                            data-dimmed={isDimmed ? '1' : '0'}
                            className={[
                              'ta-slash-row',
                              isActive ? 'ta-slash-row-active' : '',
                              isMatched ? 'ta-slash-row-matched' : '',
                              isDimmed ? 'ta-slash-row-dimmed' : '',
                            ].filter(Boolean).join(' ')}
                            onMouseDown={(e) => e.preventDefault()}
                            onMouseEnter={() => {
                              if (!pointerMovedRef.current) return;
                              if (selectedSkillId !== skill.id) {
                                selectSkill(skill.id);
                              }
                            }}
                            onClick={() => selectSkill(skill.id)}
                          >
                            <span className="ta-slash-row-main">
                              {isMatched && <span className="ta-slash-match-dot" aria-hidden="true" />}
                              <span className="ta-slash-row-slash">/{skill.id}</span>
                              {skill.playbookLink && (
                                <span className="ta-slash-pb-badge">Playbook</span>
                              )}
                            </span>
                            <span className="ta-slash-row-sub">{locale === 'en' ? skill.titleEn : skill.titleZh}</span>
                          </button>
                        );
                      })}
                    </div>
                  ))}
            </div>
          </div>

          {/* Right Pane: Spacious Control-Flow SVG Canvas or Skill Memory Anchor Card */}
          <div className="ta-slash-right">
            {mode === 'playbook' && activePlaybook ? (
              <div className="ta-slash-right-playbook" data-testid="ta-slash-right-playbook">
                <div className="ta-slash-right-header">
                  <div className="ta-slash-right-title-wrap">
                    {prevPlaybookSlug && (
                      <button
                        type="button"
                        className="ta-slash-back-crumb"
                        data-testid="ta-slash-sub-back"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={handleBackSubroutine}
                      >
                        <IconChevronLeftOutlineRegular size={12} />
                        <span>{prevPlaybookSlug}</span>
                      </button>
                    )}
                    <strong className="ta-slash-right-title">
                      {locale === 'en' ? activePlaybook.titleEn : activePlaybook.titleZh}
                    </strong>
                    <span className="ta-slash-right-slug">{activePlaybook.slug}</span>
                    <Tag tone={isReadOnly(activePlaybook) ? 'info' : 'warning'}>
                      {isReadOnly(activePlaybook) ? t('pb.badgeReadOnly') : t('pb.badgeWrite')}
                    </Tag>
                  </div>

                  <div className="ta-slash-right-controls">
                    {!showRawDoc && (
                      <>
                        <button
                          type="button"
                          className="ta-pb-zoom-btn"
                          aria-label="Zoom out"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => stepZoom(-0.12)}
                        >
                          −
                        </button>
                        <button
                          type="button"
                          className={`ta-pb-zoom-btn${zoomMode === 'fit' ? ' ta-active' : ''}`}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => setZoomMode('fit')}
                        >
                          {t('pb.zoomFit')}
                        </button>
                        <button
                          type="button"
                          className="ta-pb-zoom-btn"
                          aria-label="Zoom in"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => stepZoom(0.12)}
                        >
                          +
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className={`ta-pb-zoom-btn${showRawDoc ? ' ta-active' : ''}`}
                      data-testid="ta-slash-raw-toggle"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => setShowRawDoc((v) => !v)}
                    >
                      {t('slash.rawToggle')}
                    </button>
                  </div>
                </div>

                <div className="ta-slash-canvas-body">
                  {showRawDoc ? (
                    <div className="ta-slash-raw-doc" data-testid="ta-slash-raw-doc">
                      {activeDetail?.markdown ? (
                        <MarkdownText text={activeDetail.markdown} labels={markdownLabels} />
                      ) : loadingDoc ? (
                        <div className="ta-empty-hint">{t('common.loading')}</div>
                      ) : (
                        <div className="ta-slash-raw-fallback">
                          <p>{locale === 'en' ? activePlaybook.shortDescEn : activePlaybook.shortDescZh}</p>
                          {docError && <p className="ta-slash-doc-note">{docError}</p>}
                          {activePlaybook.mermaid && (
                            <pre className="ta-slash-mermaid-pre">{activePlaybook.mermaid}</pre>
                          )}
                        </div>
                      )}
                    </div>
                  ) : parsedGraph ? (
                    <PlaybookFlowGraph
                      graph={parsedGraph}
                      availableSlugs={availableSlugs}
                      nodeSkills={activePlaybook.nodeSkillMounts}
                      attachedSkills={attachedSkillSet}
                      focusedNodeId={focusedNodeId}
                      hideZoomBar
                      zoomMode={zoomMode}
                      manualZoom={manualZoom}
                      onScaleChange={setCurrentScale}
                      t={t}
                      onToggleFocusNode={(node) => {
                        setFocusedNodeId((cur) => (cur === node.id ? null : node.id));
                      }}
                      onJumpSubroutine={handleJumpSubroutine}
                      onToggleSkill={handleToggleSkill}
                    />
                  ) : (
                    <div className="ta-empty-hint">{t('pb.graphEmpty')}</div>
                  )}
                </div>
              </div>
            ) : (
              <div className="ta-slash-right-skill" data-testid="ta-slash-right-skill">
                <div className="ta-slash-skill-card">
                  <div className="ta-slash-skill-head">
                    <div className="ta-slash-skill-title-row">
                      <code className="ta-slash-skill-code">/{activeSkill.id}</code>
                      <strong className="ta-slash-skill-title">
                        {locale === 'en' ? activeSkill.titleEn : activeSkill.titleZh}
                      </strong>
                      {activeSkillSlotDef && (
                        <Tag tone="neutral">
                          {locale === 'en' ? activeSkillSlotDef.titleEn : activeSkillSlotDef.titleZh}
                        </Tag>
                      )}
                      {activeSkill.playbookLink && (
                        <button
                          type="button"
                          className="ta-slash-backlink-pill"
                          data-testid={`ta-slash-skill-playbook-link-${activeSkill.playbookLink}`}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            setModePinnedByUser(true);
                            selectPlaybook(activeSkill.playbookLink!, { scroll: true });
                          }}
                        >
                          Playbook: {activeSkill.playbookLink} ↗
                        </button>
                      )}
                    </div>
                    <p className="ta-slash-skill-desc">
                      {locale === 'en' ? activeSkill.shortDescEn : activeSkill.shortDescZh}
                    </p>
                    <p className="ta-slash-skill-when">
                      {locale === 'en' ? activeSkill.whenToUseEn : activeSkill.whenToUseZh}
                    </p>
                  </div>

                  {skillCloseCalls.length > 0 && (
                    <section className="ta-slash-anchor-section" data-testid="ta-slash-close-calls">
                      <div className="ta-slash-anchor-title">{t('slash.closeCallsTitle')}</div>
                      {skillCloseCalls.map((group) => (
                        <div key={group.id} className="ta-slash-cc-group">
                          <div className="ta-slash-cc-heading">{group.title}</div>
                          <div className="ta-slash-cc-list">
                            {group.items.map((item) => {
                              const isCurrent = item.targetKind === 'skill' && item.targetId === activeSkill.id;
                              const isBuiltin = item.targetKind === 'builtin';
                              if (isBuiltin) {
                                return (
                                  <div
                                    key={item.ref}
                                    data-testid={`ta-slash-cc-row-${item.targetId}`}
                                    className="ta-slash-cc-row ta-slash-cc-builtin"
                                  >
                                    <div className="ta-slash-cc-ref-wrap">
                                      <code className="ta-slash-cc-ref">{item.ref}</code>
                                      <span className="ta-slash-cc-tag">{t('slash.builtinBadge')}</span>
                                    </div>
                                    <span className="ta-slash-cc-diff">
                                      {locale === 'en' ? item.diffEn : item.diffZh}
                                    </span>
                                  </div>
                                );
                              }
                              return (
                                <button
                                  key={item.ref}
                                  type="button"
                                  data-testid={`ta-slash-cc-row-${item.targetId}`}
                                  className={`ta-slash-cc-row${isCurrent ? ' ta-current' : ''}`}
                                  onMouseDown={(e) => e.preventDefault()}
                                  onClick={() => handleCloseCallClick(item)}
                                >
                                  <div className="ta-slash-cc-ref-wrap">
                                    <code className="ta-slash-cc-ref">{item.ref}</code>
                                    {isCurrent && (
                                      <span className="ta-slash-cc-tag ta-current">{t('slash.currentBadge')}</span>
                                    )}
                                    {item.targetKind === 'playbook' && (
                                      <span className="ta-slash-cc-tag">Playbook</span>
                                    )}
                                  </div>
                                  <span className="ta-slash-cc-diff">
                                    {locale === 'en' ? item.diffEn : item.diffZh}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </section>
                  )}

                  <section className="ta-slash-anchor-section" data-testid="ta-slash-backlinks">
                    <div className="ta-slash-anchor-title">{t('slash.backlinksTitle')}</div>
                    {skillBacklinks.length === 0 ? (
                      <div className="ta-slash-empty-backlinks">{t('slash.noBacklinks')}</div>
                    ) : (
                      <div className="ta-slash-backlinks-list">
                        {skillBacklinks.map((pb) => (
                          <button
                            key={pb.slug}
                            type="button"
                            data-testid={`ta-slash-backlink-${pb.slug}`}
                            className="ta-slash-backlink-pill"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => {
                              setModePinnedByUser(true);
                              selectPlaybook(pb.slug, { scroll: true });
                            }}
                          >
                            <span>{locale === 'en' ? pb.titleEn : pb.titleZh}</span>
                            <code className="ta-slash-backlink-slug">{pb.slug}</code>
                            <span aria-hidden="true">↗</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </section>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Bottom Transparent 1-Line Command Preview Bar */}
        <div className="ta-slash-footer">
          <div className="ta-slash-preview-wrap" data-testid="ta-slash-preview" title={previewText}>
            <code className="ta-slash-preview-text">{previewText}</code>
            {mode === 'playbook' && focusedNode && (
              <span className="sr-only">
                {formatTemplate(t('pb.focusLabel'), { label: compactLabel(focusedNode.label) })}
              </span>
            )}
          </div>
          <div className="ta-slash-footer-actions">
            <Button
              variant="ghost"
              size="sm"
              data-testid="ta-slash-draft-task-btn"
              disabled={!draftTargetPlaybook || isGuest || roomClosed || drafting}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void handleDraftTask()}
            >
              {t('slash.draftTaskBtn')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              data-testid="ta-slash-insert-btn"
              onMouseDown={(e) => e.preventDefault()}
              onClick={confirmInsert}
            >
              {t('slash.insertBtn')}
            </Button>
          </div>
        </div>
      </div>
    );
  },
);
