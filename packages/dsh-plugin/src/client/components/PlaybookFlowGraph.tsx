import { useEffect, useMemo, useRef, useState } from 'react';
import {
  layoutMermaidFlowchart,
  roundedDiamondPath,
  type LayoutMermaidNode,
  type ParsedMermaidGraph,
  type ParsedMermaidNode,
} from '../../shared/playbook-mermaid.ts';
import type { TailAgentLocaleKey } from '../locales.ts';

interface PlaybookFlowGraphProps {
  readonly graph: ParsedMermaidGraph;
  readonly availableSlugs: readonly string[];
  readonly focusedNodeId: string | null;
  readonly t: (key: TailAgentLocaleKey, vars?: Readonly<Record<string, string | number>>) => string;
  readonly onToggleFocusNode: (node: ParsedMermaidNode) => void;
  readonly onJumpSubroutine: (slug: string, node: ParsedMermaidNode) => void;
}

const MIN_ZOOM = 0.45;
const MAX_ZOOM = 1.45;

export function PlaybookFlowGraph({
  graph,
  availableSlugs,
  focusedNodeId,
  t,
  onToggleFocusNode,
  onJumpSubroutine,
}: PlaybookFlowGraphProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [viewportWidth, setViewportWidth] = useState(330);
  const [zoomMode, setZoomMode] = useState<'fit' | 'manual'>('fit');
  const [manualZoom, setManualZoom] = useState(0.85);

  const layout = useMemo(
    () => layoutMermaidFlowchart(graph, { availableSlugs }),
    [graph, availableSlugs],
  );

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const update = () => {
      const w = el.clientWidth;
      if (w > 40) setViewportWidth(w);
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Reset to fit mode when switching playbooks.
  useEffect(() => {
    setZoomMode('fit');
  }, [graph]);

  // Keep clicked focused node visibly centered inside the scrollable viewport.
  useEffect(() => {
    if (!focusedNodeId) return;
    const vp = viewportRef.current;
    if (!vp) return;
    const el = vp.querySelector(`[data-testid="ta-pb-node-${CSS.escape(focusedNodeId)}"]`);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    }
  }, [focusedNodeId]);

  const fitScale = useMemo(() => {
    const usableW = Math.max(200, viewportWidth - 16);
    if (layout.width <= usableW) return 1;
    return Math.max(MIN_ZOOM, Math.min(1, usableW / layout.width));
  }, [viewportWidth, layout.width]);

  const scale = zoomMode === 'fit' ? fitScale : manualZoom;
  const scaledW = Math.round(layout.width * scale);
  const scaledH = Math.round(layout.height * scale);

  const stepZoom = (delta: number) => {
    const base = zoomMode === 'fit' ? fitScale : manualZoom;
    const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, +(base + delta).toFixed(2)));
    setZoomMode('manual');
    setManualZoom(next);
  };

  if (layout.nodes.length === 0) {
    return <div className="ta-empty-hint">{t('pb.graphEmpty')}</div>;
  }

  const handleNodeClick = (node: LayoutMermaidNode) => {
    if (node.kind === 'subroutine' && node.targetPlaybookSlug) {
      onJumpSubroutine(node.targetPlaybookSlug, node);
      return;
    }
    onToggleFocusNode(node);
  };

  return (
    <div className="ta-pb-graph-card" data-testid="ta-pb-flow-graph">
      <div className="ta-pb-zoom-bar">
        <span className="ta-pb-zoom-hint">{t('pb.focusHint')}</span>
        <div className="ta-pb-zoom-controls">
          <button
            type="button"
            className="ta-pb-zoom-btn"
            data-testid="ta-pb-zoom-out"
            aria-label="Zoom out"
            onClick={() => stepZoom(-0.12)}
          >
            −
          </button>
          <button
            type="button"
            className={`ta-pb-zoom-btn${zoomMode === 'fit' ? ' ta-active' : ''}`}
            data-testid="ta-pb-zoom-fit"
            onClick={() => setZoomMode('fit')}
          >
            {t('pb.zoomFit')}
          </button>
          <button
            type="button"
            className="ta-pb-zoom-btn"
            data-testid="ta-pb-zoom-in"
            aria-label="Zoom in"
            onClick={() => stepZoom(0.12)}
          >
            +
          </button>
          <span className="ta-pb-zoom-pct">{Math.round(scale * 100)}%</span>
        </div>
      </div>

      <div className="ta-pb-graph-viewport" ref={viewportRef}>
        <svg
          className="ta-pb-svg"
          data-testid="ta-pb-svg"
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          width={scaledW}
          height={scaledH}
          role="img"
          aria-label="Playbook flowchart"
        >
          <defs>
            <marker
              id="ta-pb-arrow-solid"
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6.5"
              markerHeight="6.5"
              orient="auto-start-reverse"
            >
              <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" className="ta-pb-arrow-fill-solid" />
            </marker>
            <marker
              id="ta-pb-arrow-dashed"
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6.5"
              markerHeight="6.5"
              orient="auto-start-reverse"
            >
              <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" className="ta-pb-arrow-fill-dashed" />
            </marker>
          </defs>

          {/* Subgraph containers */}
          {layout.subgraphs.map((sg) => (
            <g key={sg.id} className="ta-pb-subgraph">
              <rect
                x={sg.x}
                y={sg.y}
                width={sg.w}
                height={sg.h}
                rx={12}
                className="ta-pb-subgraph-box"
              />
              <text
                x={sg.x + 12}
                y={sg.y + 18}
                fontSize={10.5}
                className="ta-pb-subgraph-title"
              >
                {sg.title}
              </text>
            </g>
          ))}

          {/* Edges */}
          {layout.edges.map((edge) => (
            <g key={edge.id} className="ta-pb-edge-group">
              <path
                d={edge.pathD}
                fill="none"
                className={edge.style === 'dashed' || edge.isBackEdge ? 'ta-pb-edge-dashed' : 'ta-pb-edge-solid'}
                markerEnd={edge.style === 'dashed' || edge.isBackEdge ? 'url(#ta-pb-arrow-dashed)' : 'url(#ta-pb-arrow-solid)'}
              />
              {edge.labelPos && (
                <g className="ta-pb-edge-label">
                  <rect
                    x={edge.labelPos.x}
                    y={edge.labelPos.y}
                    width={edge.labelPos.w}
                    height={edge.labelPos.h}
                    rx={6}
                    className={edge.style === 'dashed' || edge.isBackEdge ? 'ta-pb-edge-pill-dashed' : 'ta-pb-edge-pill'}
                  />
                  {edge.labelPos.lines.map((line, idx) => (
                    <text
                      key={idx}
                      x={edge.labelPos!.x + edge.labelPos!.w / 2}
                      y={edge.labelPos!.y + 13 + idx * 14}
                      fontSize={10.5}
                      textAnchor="middle"
                      className="ta-pb-edge-text"
                    >
                      {line}
                    </text>
                  ))}
                </g>
              )}
            </g>
          ))}

          {/* Nodes */}
          {layout.nodes.map((node) => {
            const isFocused = focusedNodeId === node.id;
            const isSub = node.kind === 'subroutine';
            const isDec = node.kind === 'decision';
            const firstLineY = node.cy - ((node.lines.length - 1) * node.lineHeight) / 2 + node.fontSize * 0.35;

            return (
              <g
                key={node.id}
                data-testid={`ta-pb-node-${node.id}`}
                className={[
                  'ta-pb-node',
                  isDec ? 'ta-pb-node-decision' : isSub ? 'ta-pb-node-subroutine' : 'ta-pb-node-step',
                  isFocused ? 'ta-pb-node-focused' : '',
                ].filter(Boolean).join(' ')}
                role="button"
                tabIndex={0}
                aria-label={isSub && node.targetPlaybookSlug ? `${node.label} (${node.targetPlaybookSlug})` : node.label}
                aria-pressed={isFocused}
                onClick={() => handleNodeClick(node)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    handleNodeClick(node);
                  }
                }}
              >
                {isDec ? (
                  <path
                    d={roundedDiamondPath(node.cx, node.cy, node.w, node.h, 7)}
                    className="ta-pb-shape ta-pb-shape-decision"
                  />
                ) : (
                  <>
                    <rect
                      x={node.x}
                      y={node.y}
                      width={node.w}
                      height={node.h}
                      rx={isSub ? 8 : 10}
                      className={`ta-pb-shape ${isSub ? 'ta-pb-shape-subroutine' : 'ta-pb-shape-step'}`}
                    />
                    {isSub && (
                      <>
                        <line x1={node.x + 10} y1={node.y} x2={node.x + 10} y2={node.y + node.h} className="ta-pb-sub-bar" />
                        <line x1={node.x + node.w - 10} y1={node.y} x2={node.x + node.w - 10} y2={node.y + node.h} className="ta-pb-sub-bar" />
                      </>
                    )}
                  </>
                )}

                {node.lines.map((line, idx) => (
                  <text
                    key={idx}
                    x={node.cx}
                    y={+(firstLineY + idx * node.lineHeight).toFixed(1)}
                    fontSize={node.fontSize}
                    textAnchor="middle"
                    className={`ta-pb-label${isDec ? ' ta-pb-label-decision' : ''}${isSub ? ' ta-pb-label-subroutine' : ''}`}
                  >
                    {line}
                  </text>
                ))}

                {isSub && node.targetPlaybookSlug && (
                  <text
                    x={node.x + node.w - 18}
                    y={node.y + 13}
                    fontSize={10}
                    textAnchor="middle"
                    className="ta-pb-sub-jump"
                  >
                    ↗
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}
