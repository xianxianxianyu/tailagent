import { Folder, MessageSquare, Search, Settings, Terminal } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type {
  PanelSessionEntry,
  Room,
  SettingsTab,
  WorkspaceListItem,
} from "../api/types.ts";
import { classifyRoom, roomCategoryLabel } from "../utils/format.ts";

interface CommandPaletteProps {
  rooms: Room[];
  sessions: PanelSessionEntry[];
  workspaces: WorkspaceListItem[];
  onSelectRoom: (roomId: string) => void;
  onSelectSession: (sessionId: string) => void;
  onOpenSettings: (tab: SettingsTab) => void;
  onClose: () => void;
}

interface PaletteItem {
  id: string;
  group: "Rooms" | "Sessions" | "Workspaces" | "Settings";
  title: string;
  subtitle: string;
  searchText: string;
  action: () => void;
}

export function CommandPalette({
  rooms,
  sessions,
  workspaces,
  onSelectRoom,
  onSelectSession,
  onOpenSettings,
  onClose,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  const items = useMemo<PaletteItem[]>(() => {
    const out: PaletteItem[] = [];

    for (const r of rooms) {
      const cat = roomCategoryLabel(classifyRoom(r));
      out.push({
        id: `room:${r.id}`,
        group: "Rooms",
        title: r.name,
        subtitle: cat,
        searchText: `${r.name} ${r.kind} ${cat} ${r.id}`.toLowerCase(),
        action: () => {
          onSelectRoom(r.id);
          onClose();
        },
      });
    }

    for (const s of sessions) {
      out.push({
        id: `session:${s.sessionId}`,
        group: "Sessions",
        title: s.title,
        subtitle: `${s.role} · ${s.workspaceSlug} · ${s.physicalState}`,
        searchText: `${s.title} ${s.role} ${s.workspaceSlug} ${s.sessionId} ${s.semanticState} ${s.physicalState}`.toLowerCase(),
        action: () => {
          onSelectSession(s.sessionId);
        },
      });
    }

    for (const ws of workspaces) {
      const directRoom = rooms.find((r) => r.id === `room_direct_${ws.slug}`);
      out.push({
        id: `ws:${ws.id}`,
        group: "Workspaces",
        title: ws.name,
        subtitle: ws.slug,
        searchText: `${ws.name} ${ws.slug} ${ws.repoPath ?? ""}`.toLowerCase(),
        action: () => {
          if (directRoom) {
            onSelectRoom(directRoom.id);
            onClose();
          } else {
            onOpenSettings("workspaces");
          }
        },
      });
    }

    const settingsEntries: Array<{ tab: SettingsTab; title: string; sub: string }> = [
      { tab: "workspaces", title: "Settings: Workspaces", sub: "Mount & manage repos" },
      { tab: "playbooks", title: "Settings: Playbooks", sub: "SOPs, autonomy & case law" },
      { tab: "automations", title: "Settings: Automations", sub: "Triggers & manual fire" },
      { tab: "archive", title: "Settings: Archive Search", sub: "FTS5 history" },
    ];
    for (const s of settingsEntries) {
      out.push({
        id: `settings:${s.tab}`,
        group: "Settings",
        title: s.title,
        subtitle: s.sub,
        searchText: `${s.title} ${s.sub} settings`.toLowerCase(),
        action: () => {
          onOpenSettings(s.tab);
        },
      });
    }

    return out;
  }, [rooms, sessions, workspaces, onSelectRoom, onSelectSession, onOpenSettings, onClose]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items.slice(0, 18);
    return items.filter((item) => item.searchText.includes(q)).slice(0, 18);
  }, [items, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIndex((i) => (filtered.length > 0 ? (i + 1) % filtered.length : 0));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIndex((i) =>
          filtered.length > 0 ? (i - 1 + filtered.length) % filtered.length : 0,
        );
      } else if (e.key === "Enter") {
        e.preventDefault();
        filtered[activeIndex]?.action();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [filtered, activeIndex, onClose]);

  const groupIcon = (group: PaletteItem["group"]) => {
    switch (group) {
      case "Rooms":
        return <MessageSquare size={13} strokeWidth={1.75} />;
      case "Sessions":
        return <Terminal size={13} strokeWidth={1.75} />;
      case "Workspaces":
        return <Folder size={13} strokeWidth={1.75} />;
      case "Settings":
        return <Settings size={13} strokeWidth={1.75} />;
    }
  };

  return (
    <div
      className="modal-backdrop palette-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Quick switcher"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="palette-panel" data-testid="command-palette">
        <div className="palette-input-row">
          <Search size={15} strokeWidth={1.75} className="palette-search-icon" />
          <input
            type="text"
            className="palette-input"
            placeholder="Jump to room, session, workspace, or settings…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoFocus
          />
          <kbd className="palette-esc">ESC</kbd>
        </div>

        <div className="palette-list" role="listbox">
          {filtered.length === 0 ? (
            <div className="panel-empty">No matching results.</div>
          ) : (
            filtered.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={idx === activeIndex}
                className={`palette-row ${idx === activeIndex ? "is-active" : ""}`}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => item.action()}
              >
                <span className="palette-row-icon">{groupIcon(item.group)}</span>
                <span className="palette-row-title">{item.title}</span>
                <span className="palette-row-sub mono">{item.subtitle}</span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
