# TailAgent

**TailAgent** is an in-process [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness) Cordis plugin for zero-daemon peer pairing and unified human + agent rooms across Tailnet and LAN.

- **Zero extra daemon**: Runs strictly inside `dsh` (`dsh web`, `dsh desktop`, `dsh tui`, `dsh headless`, `dsh sdk`), following Cordis startup and dispose lifecycles.
- **Zero manual static tokens**: Auto-generates and persists an Ed25519 keypair (`$DSH_HOME/tailagent/identity.json`, mode `0600`).
- **Two pure-TypeScript packages**: Cross-platform macOS + Ubuntu Linux with zero native C++ addons (`node:crypto`, `node:sqlite`, `node:dgram`, pure-JS `ws`).
- **Three anti-token-burn guardrails**:
  1. **H2H = 0 Token**: Messages with no `@agent` mention deliver to humans with zero agent wakeups.
  2. **Mention-only incremental wake**: Only explicitly `@mentioned` agents wake, receiving only delta messages since their `last_read_seq`.
  3. **Hop circuit breaker + human takeover**: A2A chains track `hop / max_hops` (default `6`), replies without `@agent` terminate cleanly, hitting `max_hops` posts a visible circuit-breaker notice, and any human message interrupts and resets the loop.

## Architecture

```text
packages/core (@tailagent/core)       # Framework-agnostic pure TS core (bundled into dsh-tailagent)
  - identity.ts                       # Ed25519 keypair & PeerId derivation
  - storage.ts                        # Built-in node:sqlite (WAL) persistence
  - discovery/tailscale.ts            # tailscale status/whois + Linux LocalAPI
  - discovery/mdns.ts                 # Pure-JS mDNS (_tailagent._tcp.local)
  - pairing.ts                        # 6-digit HMAC-bound LAN pairing, Tailnet match, tombstone dismatch
  - transport.ts                      # Dedicated peer HTTP/WS port (default 7420), mutual Ed25519 auth
  - rooms.ts                          # Single-primary room engine (owner seq + live WS replication)
  - router.ts                         # @mention router, incremental delta cursors, hop circuit breaker

packages/dsh-plugin (dsh-tailagent)   # Thin dsh Cordis bundle wrapper (published .tgz)
  - src/index.ts                      # Service lifecycle + optional injects (tools, webServer, agents)
  - src/tools.ts                      # 8 compact Agent tools (tailagent_*)
  - src/web-ui.ts                     # Lightweight authenticated UI mounted on dsh's 127.0.0.1 web server
  - src/wake.ts                       # In-process ctx.agents wakeup bridge (MessageSource kind: 'tailagent')
```

`dsh`'s own admin/web API stays strictly on `127.0.0.1`. TailAgent opens only its dedicated authenticated peer port (default `7420`) for pairing and WebSocket room replication.

## Requirements

- **Node.js** `>= 24.22.3` (uses built-in `node:sqlite` and `node:crypto` Ed25519)
- **`dsh`** `>= 0.3.0-0 < 1.0.0`
- **`pnpm`** on `PATH` (used internally by `dsh plugin`)
- Optional: **Tailscale** installed and running for Tailnet discovery and `WhoIs` verification

## Install

### Option 1: Single-command install from GitHub Release (Ubuntu Linux & macOS)

No compiler, `node-gyp`, or macOS binaries are required.

```sh
dsh plugin --profile web add https://github.com/xianxianxianyu/tailagent/releases/download/v0.1.0/dsh-tailagent-0.1.0.tgz
```

Or using the helper script:

```sh
curl -fsSL https://raw.githubusercontent.com/xianxianxianyu/tailagent/main/scripts/install-dsh-plugin.sh | bash -s -- --profile web
```

Confirm the bundle layer is active:

```sh
dsh --profile web --dump-config | grep dsh-tailagent
```

### Option 2: Build and pack from source

```sh
git clone https://github.com/xianxianxianyu/tailagent.git
cd tailagent
pnpm install
pnpm run pack:plugin
dsh plugin --profile web add ./dist/dsh-tailagent-0.1.0.tgz
```

## Run & Open the UI

```sh
dsh web
```

`dsh` prints both its own authenticated `dsh web:` URL and the `tailagent:` panel URL (default `http://127.0.0.1:<port>/tailagent`). Open the `dsh web` URL first so the browser receives the session cookie, then open `/tailagent`.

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
| `TAILAGENT_AUTO_MATCH_SAME_ACCOUNT` | `tailnetAutoMatchSameAccount` | `false` (`=== '1'`) | Auto-match non-tombstoned same-account Tailnet peers |
| `TAILAGENT_MAX_HOPS` | `defaultMaxHops` | `6` | Default A2A hop circuit-breaker limit |
| `TAILAGENT_UI_PATH` | `uiPath` | `/tailagent` | Prefix path mounted on `dsh`'s web server |
| `TAILAGENT_TAILSCALE_BIN` | `tailscaleBin` | auto-detected | Checks `tailscale` on `PATH`, then macOS app binary |

## Pairing, Rooms & Single-Sided Dismatch

### Tailnet Path (Zero Code)

- TailAgent reads `tailscale status --json` and verifies incoming Tailnet requests via `WhoIs` (Linux LocalAPI `/var/run/tailscale/tailscaled.sock` with CLI fallback; macOS app binary).
- Same-account Tailnet devices can match directly (enable `TAILAGENT_AUTO_MATCH_SAME_ACCOUNT=1` to auto-accept non-tombstoned same-account peers).
- Shared Tailnet peers always require explicit human approval.

### LAN Path (6-Digit Short-Lived Code)

- Pure-JS mDNS advertises `_tailagent._tcp.local` (manual `host:port` works everywhere).
- On Node A, click **Generate Code** (or call `tailagent_pair_code`) to issue a single-use 6-digit code (60s TTL, max 5 failed attempts).
- On Node B, enter `<host>:<port>` and the 6-digit code (or call `tailagent_match`). The code is verified via HMAC bound to both peers' Ed25519 keys — never transmitted in cleartext — and invalidated immediately after use.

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

1. Install `dsh-tailagent-0.1.0.tgz` into `dsh` on both `mac-mini` (macOS) and `moyu` (Ubuntu Linux).
2. Ensure TCP port `7420` (or your configured `TAILAGENT_PORT`) is reachable over Tailnet or LAN (`sudo ufw allow in on tailscale0 to any port 7420 proto tcp` if `ufw` is active on Ubuntu).
3. Start `dsh web` on both machines with distinct handles, e.g.:
   - Mac mini: `TAILAGENT_AGENT_HANDLE=mac-mini dsh web`
   - Ubuntu: `TAILAGENT_AGENT_HANDLE=moyu dsh web`
4. Open `/tailagent` on both machines:
   - **Tailnet**: Click **Match** next to the discovered peer (or enter `<tailscale-ip>:7420`).
   - **LAN**: Click **Generate Code** on `mac-mini`, enter `<mac-mini-lan-ip>:7420` + 6-digit code on `moyu`.
5. Create a room on `mac-mini` inviting `moyu`:
   - Send `hi from mac` (no `@mention`) → delivers immediately on `moyu`, **0 LLM tokens**.
   - Send `@moyu summarize the repo status` → wakes only `moyu`'s in-process `dsh` agent and replicates its reply back to `mac-mini`.
   - Click **Dismatch** on either machine → severs the connection, removes the peer from the room, and blocks reconnect until a fresh Match.

## Development & Tests

```sh
pnpm install
pnpm run typecheck
pnpm run test         # Core unit + integration tests (real sockets, SQLite, Ed25519)
pnpm run pack:plugin  # Build + pack + tarball hygiene & isolated install check
pnpm run test:e2e     # Real two-profile dsh E2E verification
```

## License

MIT
