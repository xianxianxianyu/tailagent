# TailAgent

**TailAgent** is an in-process [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness) Cordis plugin for zero-daemon peer pairing and unified human + agent rooms across Tailnet and LAN — **embedded natively inside the `dsh` App** as a Discord-style 3-column chatroom.

- **Native in-app UI (no extra tab)**: Registers directly in `dsh`'s left sidebar (`sidebar.panellist`, `sidebar.panellist.trailing` unread badge, and `main` panel), reuses `dsh` UI primitives (`MarkdownText`, `Modal`, `Button`, `Input`, `Tag`, `Pill`, `StateDot`, `Tooltip`, `Toast`, `Checkbox`) and `--dsw-*` theme tokens for seamless Light & Dark modes.
- **Zero extra daemon**: Runs strictly inside `dsh` (`dsh desktop`, `dsh web`, `dsh tui`, `dsh headless`, `dsh sdk`), following Cordis startup and dispose lifecycles.
- **Zero manual static tokens**: Auto-generates and persists an Ed25519 keypair (`$DSH_HOME/tailagent/identity.json`, mode `0600`).
- **Two pure-TypeScript packages**: Cross-platform macOS + Ubuntu Linux with zero native C++ addons (`node:crypto`, `node:sqlite`, `node:dgram`, pure-JS `ws`).
- **Three anti-token-burn guardrails**:
  1. **H2H = 0 Token**: Messages with no `@agent` mention deliver to humans with zero agent wakeups, shown clearly both pre-send and on message rows.
  2. **Mention-only incremental wake**: Only explicitly `@mentioned` agents wake, receiving only delta messages since their `last_read_seq`.
  3. **Hop circuit breaker + human takeover**: A2A chains track `hop / max_hops` (default `6`), replies without `@agent` terminate cleanly, hitting `max_hops` posts a visible circuit-breaker notice, and any human message interrupts and resets the loop.
- **LAN Stealth & Room-Scoped Privacy Invites (`v0.3.0`)**:
  - **Stealth by default on LAN**: No continuous `_tailagent._tcp.local` mDNS advertising on startup, and unauthenticated non-Tailnet `/tailagent-peer/hello` requests return minimal anonymous metadata (`protocolVersion`, `pluginVersion`, `lanInviteOpen`, optional sanitized alias hint) — never leaking email, Tailnet DNS, hostname, or interface IPs.
  - **1-step LAN room invite**: Host opens a time-limited invite inside any room (default 5m, 1–10 guests, optional `hostAlias`, history backfill default `0`, knock-to-join default `true`) producing both a **6-digit code** (ephemeral `v=2` mDNS invite record) and a **`ta://<ip>:<port>/<code>` short link** with a zero-dependency inline SVG QR code.
  - **Room-scoped guest sandbox & 3-tier `@agent` guardrails**: Guests never become global trusted peers, are strictly confined to a single `roomId` on WS and HTTP (`4403` on cross-room access, instant revoke on Kick / Close Room), respect `historyBackfill`, and honor per-room `guestAgentPolicy` (`h2h_only` / `approve_on_mention` default / `open_a2a`). Owners can explicitly promote a guest to a trusted peer at any time.
- **Mouth-Brain-Hand Architecture (`v0.4.0`–`v0.6.0`)**:
  - **Mouth (`dsh` fast model) & Task Markdown Panel**: Rooms bind local Git repositories (`main` + worktrees). Draft tasks in the right **Task Markdown Panel** (`rev N` immutable revisions, Preview / Edit / Diff, `expectedRev` CAS `409` conflict guard) and explicitly click **Confirm & Dispatch** before anything executes. Zero-copy `PlaybookRegistry` reads local `moyu playbook --json`.
  - **Brain (Deterministic Control Shell + Preflight) & Pluggable Hands**: SQLite-backed single-writer worktree locks (`idx_workspaces_single_active_writer`), shared read-only occupancy on `main`, two-phase `bug-fix` promotion (`main` repro → isolated `fix/<slug>` worktree), crash recovery, and live 200ms-throttled CoT execution cards with Stop & approval controls. `HandRunnerRegistry` defaults to `AgyDirectoryRunner` (`agy --print --output-format stream-json`), ships an in-process `DshHandRunner` fallback (`handCli: "dsh"`), and exposes the `AgyAcpRunner` seam for future ACP/Codex/Claude runners.
  - **Cross-Machine `task.dispatch` & Heterogeneous Blind Review (`shipping`)**: Verified same-account owner peers dispatch confirmed tasks or `fresh-blind` read-only reviews over Peer WS using logical targeting (`projectSlug`, `branch`, `baseRef` — never host absolute paths). Strictly rejects `room-guest` and non-same-account peers (`403`). Control Shell hard-enforces distinct `handSessionId` and `externalConvId` (`blindReviewVerified: true`) before recording verdicts (`approved | changes_requested | blocked`) on the parent task.
  - **Live `Fleet` Dashboard & Room Topbar Mini Pulse**: Real-time `fleet.telemetry` gossip over authenticated same-account Peer WS (strictly hidden from `room-guest` and LAN peers) renders per-machine cards, expandable Project → Workspace → Hand Session trees, running task queues, and a clickable Topbar Mini Pulse pill (`2 running · 1 GC ready` / `Idle`).
  - **Scheduled Project GC (`worktree-cleanup`) & Stacked Merge Coordinator (`git patch-id`)**: Periodic read-only GC scans (`TAILAGENT_GC_INTERVAL_MS`, default 6h, `0` disables) classify `git worktree list --porcelain` into `safe_to_remove` / `needs_review` / `active_protected`, never auto-delete, and re-verify `merged && clean && !activeSession && !activeWriteLease` right before owner-confirmed `git worktree remove` + `prune` (preserving branch refs). DAG-aware stacked merge validates bottom-up topological order, preserves blind-review verdicts across clean rebases when `git patch-id` matches (or marks `needs_reverify` on drift), and cleanly aborts conflicts leaving `main` spotless.
- **In-flight Task Board, Clean Composer & `/` Dual-Pane Slash Canvas Palette (`v0.8.0`)**:
  - **Pure right-side In-flight multi-card Task Board**: Dedicated task board drawer with no tab clutter — pins **`Needs you`** (`approval`, `blocked`, `ready_to_merge`, `draft`) at the top, stacks active **`In flight`** cards with live progress bars and builder self-updates (`[TAILAGENT_STATUS]` / `[TAILAGENT_PLAN_STEP]` markers with automatic tool-call heartbeat fallbacks), highlights stale working cards (`no word for a while`) without killing agents, and collapses **`Completed`** at the bottom.
  - **De-cluttered composer & flexible room chrome**: Removes the bottom `0 token` status bar and uninvited auto-floating workflow pills; keeps the collapsible left Room rail toggle and the Room header **Members** popover intact.
  - **Spacious `/` Dual-Pane Slash Canvas Palette (100% offline-capable)**: Typing `/` (at start or after whitespace) or clicking the subtle `/` trigger opens a floating dual-pane overlay (`~820px` wide) with zero network/CLI dependency (bundles all **26 fixed 6-stage Playbooks** with Mermaid flowcharts & mounted `/skill` SVG pills, **37 fixed 4-verb-slot Skills** + quiet system entry & Playbook-linked groups, and **10 Close-Calls disambiguation groups**, merged with live `PlaybookRegistry` playbooks). Supports `Tab` switching, `↑`/`↓` + `Enter` insertion (preserving pre-slash text), passive pre-slash + active post-slash **in-place Match highlighting** (never scrambling fixed spatial coordinates), subroutine jump breadcrumbs, Skill Memory Anchor cards with Close-Calls & reverse Playbook backlinks, and a 1-line command preview with direct task drafting.

## Architecture

```text
packages/core (@tailagent/core)       # Framework-agnostic pure TS core (bundled into dsh-tailagent)
  - identity.ts                       # Ed25519 keypair & PeerId derivation
  - storage.ts / workspace-store.ts   # Built-in node:sqlite (WAL) persistence (20 tables + migrations)
  - discovery/tailscale.ts            # tailscale status/whois + Linux LocalAPI
  - discovery/mdns.ts                 # Pure-JS mDNS (_tailagent._tcp.local)
  - pairing.ts                        # 6-digit HMAC-bound LAN pairing, Tailnet match, tombstone dismatch
  - transport.ts / protocol.ts        # Dedicated peer HTTP/WS port (7420), capability negotiation
  - rooms.ts / router.ts              # Single-primary room engine, @mention router, hop circuit breaker
  - playbooks.ts / workspaces.ts      # Zero-copy moyu CLI bridge & git worktree binding manager
  - brain/*                           # DeterministicControlShell, preflight planner, BrainScheduler
  - hand/*                            # HandRunnerRegistry, AgyDirectoryRunner, DshHandRunner, AgyAcpRunner
  - cross-node-dispatch.ts            # Logical-slug task.dispatch & blind-review isolation
  - fleet-telemetry.ts                # Same-account zero-path fleet.telemetry gossip
  - maintenance/gc.ts                 # Read-only Project GC auditor & confirmed cleanup
  - maintenance/merge-stack.ts        # DAG-aware stacked merge & git patch-id verifier

packages/dsh-plugin (dsh-tailagent)   # Dual-face dsh Cordis bundle wrapper (published .tgz)
  - src/index.ts                      # Service lifecycle + DshHandRunner & wake bridge wiring
  - src/dsh-hand-adapter.ts           # In-process Cordis DshHandExecutor adapter
  - src/tools.ts / mouth-tools.ts     # TailAgent room, invite, playbook, workspace & task draft tools
  - src/api-routes.ts                 # Owner-authenticated /api/tailagent.{rpc,events} (Web + Desktop)
  - src/web-ui.ts                     # Legacy /tailagent redirect + /tailagent/api/* compatibility
  - src/wake.ts                       # In-process ctx.agents wakeup bridge (MessageSource kind: 'tailagent')
  - src/shared/api.ts                 # Shared RPC contract & @mention parser (browser-safe)
  - src/client/*                      # Native React UI: Rooms + Task Panel, Fleet + GC/Merge, Settings
```

`dsh`'s own admin/web API stays strictly on `127.0.0.1` (or `dsh-app://` in Desktop). TailAgent opens only its dedicated authenticated peer port (default `7420`) for pairing and WebSocket room replication.

## Requirements

- **Node.js** `>= 24.22.3` (uses built-in `node:sqlite` and `node:crypto` Ed25519)
- **`dsh`** `>= 0.3.0-0 < 1.0.0`
- **`pnpm`** on `PATH` (used internally by `dsh plugin`)
- Optional: **Tailscale** installed and running for Tailnet discovery and `WhoIs` verification

## Install

No compiler, `node-gyp`, or macOS binaries are required. `dsh-tailagent-0.8.0.tgz` contains both the Node Host bundle (`lib/index.js`) and the browser Client bundle (`lib/client.js`) with zero native dependencies.

### `dsh web` profile (Ubuntu Linux & macOS)

```sh
dsh plugin --profile web add https://github.com/xianxianxianyu/tailagent/releases/download/v0.8.0/dsh-tailagent-0.8.0.tgz
```

Or using the helper script:

```sh
curl -fsSL https://raw.githubusercontent.com/xianxianxianyu/tailagent/main/scripts/install-dsh-plugin.sh | bash -s -- --profile web
```

Confirm the bundle layer is active:

```sh
dsh --profile web --dump-config | grep dsh-tailagent
```

### `dsh desktop` profile (DeepSeek Harness Desktop — macOS & Linux)

The `dsh` CLI intentionally reserves the `desktop` profile for the Electron app (`error: profile "desktop" is managed exclusively by the Electron application`). Install directly inside **DeepSeek Harness Desktop**:

1. Open **DeepSeek Harness Desktop**.
2. Go to **Plugins** in the left sidebar → **Add plugin**.
3. Paste the release tarball URL (or a local `.tgz` path):
   ```text
   https://github.com/xianxianxianyu/tailagent/releases/download/v0.8.0/dsh-tailagent-0.8.0.tgz
   ```
4. Enable **TailAgent** — it appears immediately in the left sidebar next to Plugins and Tasks.

### Build and pack from source

```sh
git clone https://github.com/xianxianxianyu/tailagent.git
cd tailagent
pnpm install
pnpm run pack:plugin
dsh plugin --profile web add ./dist/dsh-tailagent-0.8.0.tgz
```

## Open the In-App Chatroom

Start `dsh web` (or open DeepSeek Harness Desktop) and click **TailAgent** in the left sidebar:

```sh
dsh web
```

There is **no separate browser tab or `/tailagent` URL required**. (Opening `/tailagent` directly cleanly redirects back to the main `dsh` App.)

The 3-column Discord-style layout adapts automatically to narrower panes:
- **Left Sidebar (collapsible)**: Self identity (click or use the edit icon to rename your display name & `@agentHandle` locally), live SSE & Tailnet status, Rooms (`# room-name`, unread badges, owner star, `+ Create Room`), bound Workspaces, and Peers & Pairing (Tailnet 1-click Match, LAN 6-digit code generator with live countdown, Join with Code, Pending Approvals, and Tombstone/Dismatch status).
- **Center Chat Stream, Clean Composer & `/` Slash Canvas Palette**: Compact author-grouped messages (account-scoped Human identity across all of a user's Tailnet machines with subtle `via <device>` tags when multi-device), `HUMAN` / `AGENT` pills, `0 tokens` H2H indicator, `hop X/Y` badges, centered system notices, native `dsh` Markdown & Shiki code-block rendering, live `@` mention autocomplete, a clean clutter-free composer (no bottom `0 token` bar or uninvited popups), a Room header **Members** popover (grouped Humans/Agents with presence, `@mention`, and `Dismatch`), and the `/` Dual-Pane Slash Canvas Palette.
- **Right In-flight Task Board (pure task drawer)**: Dedicated multi-card Task Board with `Needs you` pinned on top, stacked active `In flight` cards (live status summaries, `3px` progress bar, Plan steps, stale heartbeat badge), collapsed `Completed` section, and click-card drill-down (Plan, Spec, Edit, Diff, Stop, Blind Review, Merge).

## Configuration

Override defaults via environment variables or your profile's `cordis.patch.yml`:

| Env Var | Config Field | Default | Notes |
| --- | --- | --- | --- |
| `TAILAGENT_DATA_DIR` | `dataDir` | `$DSH_HOME/tailagent` | Stores `identity.json` (`0600`) and `tailagent.sqlite` |
| `TAILAGENT_DISPLAY_NAME` | `displayName` | OS hostname | Display name shown to peers |
| `TAILAGENT_AGENT_HANDLE` | `agentHandle` | sanitized hostname | `@mention` handle (lowercase `a-z0-9_-`) |
| `TAILAGENT_HOST` | `peerHost` | `0.0.0.0` | Dedicated peer port bind address |
| `TAILAGENT_PORT` | `peerPort` | `7420` | Dedicated peer HTTP/WS port (`0` = OS-assigned) |
| `TAILAGENT_MDNS` | `enableMdns` | `true` (`!= '0'`) | Pure-JS mDNS (`_tailagent._tcp.local`) |
| `TAILAGENT_TAILNET` | `enableTailnet` | `true` (`!= '0'`) | Tailscale discovery & `WhoIs` verification |
| `TAILAGENT_AUTO_MATCH_SAME_ACCOUNT` | `tailnetAutoMatchSameAccount` | `true` (`!= '0'`) | Auto-match non-tombstoned same-account Tailnet peers |
| `TAILAGENT_MAX_HOPS` | `defaultMaxHops` | `6` | Default A2A hop circuit-breaker limit |
| `TAILAGENT_UI_PATH` | `uiPath` | `/tailagent` | Legacy redirect & HTTP API compatibility prefix |
| `TAILAGENT_MOUTH_PROVIDER` | `mouthProvider` | *(dsh default)* | Optional fast LLM provider override for Mouth sessions |
| `TAILAGENT_MOUTH_MODEL` | `mouthModel` | *(dsh default)* | Optional fast LLM model ID override (e.g. `deepseek-chat`) |
| `TAILAGENT_PERMISSION_PRESET` | `permissionPreset` | `workspace-write` | `read-only` / `workspace-write` / `danger-full-access` |
| `TAILAGENT_BRAIN_MODEL` | `brainModel` | `gemini-4-neon-high` | Default Brain preflight model |
| `TAILAGENT_HAND_MODEL` | `handModel` | `gemini-4-neon-high` | Default Hand execution model |
| `TAILAGENT_AGY_BIN` | `agyBin` | auto-detected | Optional explicit path to `agy` CLI (`handCli: "dsh"` uses in-process `dsh`) |
| `TAILAGENT_BRAIN_AUTO_DISPATCH` | `brainAutoDispatch` | `true` (`!= '0'`) | Auto-dispatch confirmed tasks through BrainScheduler |
| `TAILAGENT_GC_INTERVAL_MS` | `gcIntervalMs` | `21600000` (6h) | Read-only Project GC audit interval in ms (`0` disables timer) |
| `TAILAGENT_TAILSCALE_BIN` | `tailscaleBin` | auto-detected | Checks `tailscale` on `PATH`, then macOS Homebrew/usr-local/app paths |

## Pairing, Rooms & Single-Sided Dismatch

### Tailnet Path (Zero Code)

- TailAgent reads `tailscale status --json` and verifies incoming Tailnet requests via `WhoIs` (Linux LocalAPI `/var/run/tailscale/tailscaled.sock` with CLI fallback; macOS Homebrew, `/usr/local`, and app binary fallbacks).
- Non-tombstoned same-account Tailnet devices auto-match by default (`TAILAGENT_AUTO_MATCH_SAME_ACCOUNT=0` to require explicit approval).
- Shared / different-account Tailnet peers always require explicit human approval.
- Outbound match intents persist in SQLite so pending approvals survive restarts without approval ping-pong loops.

### LAN Path (6-Digit Short-Lived Code)

- Pure-JS mDNS advertises `_tailagent._tcp.local` (manual `host:port` works everywhere).
- On Node A, click **Pair Code** (or call `tailagent_pair_code`) to issue a single-use 6-digit code (60s TTL, max 5 failed attempts).
- On Node B, click **Join Code** (or click **Join w/ Code** on a discovered LAN peer), enter `<host>:<port>` and the 6-digit code (or call `tailagent_match`). The code is verified via HMAC bound to both peers' Ed25519 keys — never transmitted in cleartext — and invalidated immediately after use.

### Single-Sided Dismatch (Hard Sever + Tombstone)

Either side can unilaterally **Dismatch** a peer at any time:
- Deletes the peer's pinned Ed25519 public key.
- Sends best-effort `peer.dismatched` notice and immediately closes active WebSocket connection(s).
- Removes the peer from locally hosted rooms with a visible system notice.
- Writes a persistent `dismatched` **tombstone** blocking auto-reconnect and Tailnet auto-match until an explicit fresh Match handshake completes (and on LAN, a fresh 6-digit code).

## Agent Tools

When `ctx.tools` is available, TailAgent registers 8 tools:

- `tailagent_peers` — list self info, discovered peers, pending matches, and matched peers
- `tailagent_pair_code` — generate a single-use 6-digit LAN pairing code
- `tailagent_match` — match over `lan` (with 6-digit code) or `tailnet`
- `tailagent_dismatch` — unilaterally dismatch and tombstone a peer
- `tailagent_room_create` — create a room with matched peers
- `tailagent_room_list` — list rooms known to this node
- `tailagent_room_send` — post a message (0 wakeups without `@agent`)
- `tailagent_room_read` — read room history with optional `afterSeq`

## Two-Node Verification (`mac-mini` ↔ `moyu`)

1. Install `dsh-tailagent-0.8.0.tgz` on both `mac-mini` (macOS Desktop or Web) and `moyu` (Ubuntu Linux `dsh web` / Desktop).
2. Ensure TCP port `7420` (or your configured `TAILAGENT_PORT`) is reachable over Tailnet or LAN (`sudo ufw allow in on tailscale0 to any port 7420 proto tcp` if `ufw` is active on Ubuntu).
3. Start `dsh` on both machines with distinct handles, e.g.:
   - Mac mini: `TAILAGENT_AGENT_HANDLE=mac-mini dsh web` (or launch Desktop)
   - Ubuntu: `TAILAGENT_AGENT_HANDLE=moyu dsh web`
4. Open **TailAgent** in the left sidebar on both machines:
   - **Tailnet**: Click **Match** next to the discovered peer (or click **Tailnet** and enter `<tailscale-ip>:7420`).
   - **LAN**: Click **Pair Code** on `mac-mini`, then **Join Code** on `moyu` with `<mac-mini-lan-ip>:7420` and the 6-digit code.
5. Click **+** next to **Rooms** on `mac-mini` to create a room inviting `moyu`:
   - Send `hi from mac` (no `@mention`) → guardrail shows `0 tokens · humans only`, delivers live via SSE on `moyu`, **0 LLM tokens**.
   - Type `@` → autocomplete shows `@moyu` and `@mac-mini`; send `@moyu summarize the repo status` → guardrail shows `Will wake @moyu (delta only)`, wakes only `moyu`'s in-process `dsh` agent, and replicates its reply back to `mac-mini`.
   - Click **Invite** in the room header anytime to add newly matched peers.
   - Click **Dismatch** on either machine → severs the connection, removes the peer from the room, and blocks reconnect until a fresh Match.

## Development & Tests

```sh
pnpm install
pnpm run typecheck
pnpm run test         # Core unit + integration tests (real sockets, SQLite, Ed25519)
pnpm run pack:plugin  # Build + pack + tarball hygiene & isolated install check
pnpm run test:e2e     # Real two-profile dsh E2E (client boot, SSE, pairing, wake, dismatch)
```

## License

MIT
