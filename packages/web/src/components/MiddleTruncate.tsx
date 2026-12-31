import { useRef, useState } from "react";
import { middleTruncate } from "../utils/format.ts";

interface MiddleTruncateProps {
  text: string;
  maxChars?: number;
  className?: string;
}

/**
 * Renders middle-truncated text (preserving prefix & suffix identity) and
 * shows a crisp tooltip directly above ONLY when actually truncated/overflowing.
 */
export function MiddleTruncate({ text, maxChars, className = "" }: MiddleTruncateProps) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [showTip, setShowTip] = useState(false);

  const displayed = maxChars ? middleTruncate(text, maxChars) : text;
  const isCharTruncated = displayed !== text;

  const handleEnter = () => {
    const el = ref.current;
    const isDomOverflow = el ? el.scrollWidth > el.clientWidth + 1 : false;
    if (isCharTruncated || isDomOverflow) {
      setShowTip(true);
    }
  };

  return (
    <span
      className={`mt-wrap ${className}`}
      onMouseEnter={handleEnter}
      onMouseLeave={() => setShowTip(false)}
    >
      <span ref={ref} className="mt-text">
        {displayed}
      </span>
      {showTip ? (
        <span className="mt-tooltip" role="tooltip">
          {text}
        </span>
      ) : null}
    </span>
  );
}
