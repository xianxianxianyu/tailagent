import { memo, useMemo, type ReactNode } from 'react';
import { MarkdownText, type MarkdownLabels } from '@deepseek-ai/dsh-client-ui-primitives/client';
import type { RoomMember } from '../../shared/api.ts';
import { hasRichMarkdown } from '../utils.ts';

interface MessageBodyProps {
  readonly content: string;
  readonly members: readonly RoomMember[];
  readonly markdownLabels: MarkdownLabels;
  readonly onMentionClick: (handle: string) => void;
}

const INLINE_TOKEN_RE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|https?:\/\/[^\s<>()]+|(?:^|[\s([【（,;:!?])@[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}(?![a-zA-Z0-9_@-]))/g;

function renderSafePlainText(
  content: string,
  members: readonly RoomMember[],
  onMentionClick: (handle: string) => void,
): ReactNode[] {
  const agentHandles = new Set(members.filter((m) => m.kind === 'agent').map((m) => m.handle.toLowerCase()));
  const nodes: ReactNode[] = [];

  INLINE_TOKEN_RE.lastIndex = 0;
  let lastIndex = 0;
  let key = 0;
  let match: RegExpExecArray | null;

  while ((match = INLINE_TOKEN_RE.exec(content)) !== null) {
    const start = match.index;
    const token = match[0] ?? '';
    if (start > lastIndex) {
      nodes.push(content.slice(lastIndex, start));
    }

    if (token.startsWith('`') && token.endsWith('`') && token.length >= 2) {
      nodes.push(
        <code key={key++} className="ta-inline-code">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('**') && token.endsWith('**') && token.length >= 4) {
      nodes.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('*') && token.endsWith('*') && token.length >= 2) {
      nodes.push(<em key={key++}>{token.slice(1, -1)}</em>);
    } else if (token.startsWith('http://') || token.startsWith('https://')) {
      nodes.push(
        <a key={key++} className="ta-inline-link" href={token} target="_blank" rel="noreferrer noopener">
          {token}
        </a>,
      );
    } else {
      const atIdx = token.indexOf('@');
      const prefix = atIdx > 0 ? token.slice(0, atIdx) : '';
      const rawHandle = atIdx >= 0 ? token.slice(atIdx + 1) : '';
      const lower = rawHandle.toLowerCase();
      if (prefix) nodes.push(prefix);
      if (rawHandle) {
        const isAgent = agentHandles.has(lower);
        nodes.push(
          <button
            key={key++}
            type="button"
            className={`ta-mention${isAgent ? ' ta-mention-agent' : ''}`}
            onClick={() => onMentionClick(rawHandle)}
          >
            @{rawHandle}
          </button>,
        );
      } else {
        nodes.push(token);
      }
    }

    lastIndex = start + token.length;
  }

  if (lastIndex < content.length) {
    nodes.push(content.slice(lastIndex));
  }
  return nodes;
}

function findMatchedMentions(content: string, members: readonly RoomMember[]): RoomMember[] {
  const seen = new Set<string>();
  const matched: RoomMember[] = [];
  const byHandle = new Map(members.map((m) => [m.handle.toLowerCase(), m]));
  const re = /(?:^|[\s([【（,;:!?])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})(?![a-zA-Z0-9_@-])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    const h = m[1]?.toLowerCase();
    if (!h || seen.has(h)) continue;
    const member = byHandle.get(h);
    if (member) {
      seen.add(h);
      matched.push(member);
    }
  }
  return matched;
}

export const MessageBody = memo(function MessageBody({
  content,
  members,
  markdownLabels,
  onMentionClick,
}: MessageBodyProps) {
  const rich = useMemo(() => hasRichMarkdown(content), [content]);
  const richMentions = useMemo(
    () => (rich ? findMatchedMentions(content, members) : []),
    [rich, content, members],
  );
  const plainNodes = useMemo(
    () => (rich ? null : renderSafePlainText(content, members, onMentionClick)),
    [rich, content, members, onMentionClick],
  );

  if (rich) {
    return (
      <div className="ta-msg-body">
        {richMentions.length > 0 && (
          <div className="ta-md-mentions-row">
            {richMentions.map((m) => (
              <button
                key={m.memberId}
                type="button"
                className={`ta-mention${m.kind === 'agent' ? ' ta-mention-agent' : ''}`}
                onClick={() => onMentionClick(m.handle)}
              >
                @{m.handle}
              </button>
            ))}
          </div>
        )}
        <MarkdownText text={content} labels={markdownLabels} />
      </div>
    );
  }

  return <div className="ta-msg-body ta-plain-text">{plainNodes}</div>;
});
