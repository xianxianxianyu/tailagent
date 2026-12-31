import { ChevronLeft, ChevronRight } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

export interface ScrollTabItem<T extends string> {
  id: T;
  label: string;
  count?: number;
}

interface ScrollTabsProps<T extends string> {
  items: ReadonlyArray<ScrollTabItem<T>>;
  activeId: T;
  onChange: (id: T) => void;
  ariaLabel: string;
}

/**
 * Horizontal tab strip with hidden native scrollbar, dynamic CSS mask-image
 * fade ONLY on overflowing edges (disappears at start/end), and subtle < > controls.
 */
export function ScrollTabs<T extends string>({
  items,
  activeId,
  onChange,
  ariaLabel,
}: ScrollTabsProps<T>) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [canLeft, setCanLeft] = useState(false);
  const [canRight, setCanRight] = useState(false);

  const updateScrollEdges = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    setCanLeft(el.scrollLeft > 2);
    setCanRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 2);
  }, []);

  useEffect(() => {
    updateScrollEdges();
    const el = scrollerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(updateScrollEdges);
    ro.observe(el);
    return () => ro.disconnect();
  }, [items, updateScrollEdges]);

  const nudge = (delta: number) => {
    scrollerRef.current?.scrollBy({ left: delta, behavior: "smooth" });
  };

  const maskClass =
    canLeft && canRight
      ? "scroll-tabs-mask-both"
      : canLeft
        ? "scroll-tabs-mask-left"
        : canRight
          ? "scroll-tabs-mask-right"
          : "";

  return (
    <div className="scroll-tabs-shell">
      {canLeft ? (
        <button
          type="button"
          className="scroll-tabs-arrow scroll-tabs-arrow-left"
          aria-label="Scroll tabs left"
          onClick={() => nudge(-120)}
        >
          <ChevronLeft size={13} strokeWidth={1.75} />
        </button>
      ) : null}

      <div
        ref={scrollerRef}
        className={`scroll-tabs-track ${maskClass}`}
        role="tablist"
        aria-label={ariaLabel}
        onScroll={updateScrollEdges}
      >
        {items.map((item) => {
          const active = item.id === activeId;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active}
              className={`scroll-tab ${active ? "is-active" : ""}`}
              onClick={() => onChange(item.id)}
            >
              <span>{item.label}</span>
              {typeof item.count === "number" && item.count > 0 ? (
                <span className="scroll-tab-count tabular">{item.count}</span>
              ) : null}
            </button>
          );
        })}
      </div>

      {canRight ? (
        <button
          type="button"
          className="scroll-tabs-arrow scroll-tabs-arrow-right"
          aria-label="Scroll tabs right"
          onClick={() => nudge(120)}
        >
          <ChevronRight size={13} strokeWidth={1.75} />
        </button>
      ) : null}
    </div>
  );
}
