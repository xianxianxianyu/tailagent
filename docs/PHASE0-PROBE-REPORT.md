# Phase 0 — Real `omp v19.9.1` Contract Probe Report

- **Date**: 2026-12-30
- **Environment**: macOS (`darwin 27.0.0`, `arm64`), Node `v26.11.1` (native `node:sqlite`, native TypeScript type-stripping), `pnpm 12.18.0`
- **Target Binary**: `/Users/moyu/.local/bin/omp` (`omp v19.9.1`)
- **Test Suite**: `tests/phase0-omp-probes.test.mjs` using reusable `packages/kernel/src/omp-rpc-client.ts`
- **Isolation Guarantee**: Every probe ran in fresh `os.tmpdir()` working directories and `--session-dir` directories with `--no-extensions --no-skills --no-rules --no-context-files --only-mcp ""` and zero mutations to user repositories or `~/.omp/agent/`.

---

## Executive Summary

| Probe | Contract Verified | Status | Key Empirical Result |
| :--- | :--- | :--- | :--- |
| **Probe 1** | Model availability (`neon` & `ds flash`) + live prompts + usage | **PASS** | Both `google-ai-ultra/gemini-4-neon` AND `deepseek/deepseek-flash` are configured, live-callable, and emit full token & USD cost telemetry |
| **Probe 2** | Protocol v2 lifecycle, `delta` filter, `prompt_result` vs `session_settled`, graceful exit, `open_session` warm resume | **PASS** | `negotiate_protocol(2)` ok; `delta` omits `partial`; `prompt_result` precedes `session_settled`; graceful exit `0`; `open_session` resumed in **11.94 ms** and recalled sentinel verbatim |
| **Probe 3** | `set_host_tools` + `set_host_uri_schemes(tailagent://)` roundtrip + `--no-tools` matrix | **PASS** | Both `host_tool_call` and `host_uri_request` roundtripped cleanly under `--tools read,glob,grep`; **`--no-tools` does NOT block `set_host_tools`** |
| **Probe 4** | `extension_ui_request` approval (deny + allow), `/btw` isolation, `steer`/`follow_up` framing | **PASS** | **Critical quirk found**: `--no-ui` fails closed on approvals (`0` UI frames); plain `--mode rpc-ui` emits real approval `select` frames; `/btw` adds `0` messages (`totalMessages` unchanged) and appends 1 `model_usage(purpose="btw")` telemetry record |
| **Probe 5** | `worktree.clone: false` via `--config` overlay + latency/RSS footprint | **PASS** | Default is `true`, overlay forces `false`, `.env.probe` not copied into new worktree; cold boot **97–109 ms**, warm resume **11.28 ms**, RSS **~239 MB idle / ~283 MB post-prompt** |

---

## Probe 1 — Model Availability (`neon` & `ds flash`)

Both target models required by `docs/SPEC.md` v1.1 are already configured and authenticated in local `omp v19.9.1` (`get_available_models` returned `12` chat models across 4 providers: `apiconnect`, `deepseek`, `google-ai-ultra`, `openai-codex`). Zero `models.yml` / provider gaps exist on this machine.

### Exact Model IDs & Capabilities

| TailAgent Role | Alias | Exact Selector (`provider/id`) | Display Name | Context Window | Max Output | Thinking Levels | Pricing (USD / 1M tokens) |
| :--- | :--- | :--- | :--- | :---: | :---: | :--- | :--- |
| **Brains & Hands** | `neon` | `google-ai-ultra/gemini-4-neon` | Gemini 4 Neon | 1,048,576 | 65,536 | `low`, `medium`, `high`, `xhigh` | in `$3.00`, out `$15.00`, cacheRead `$0.15` |
| **Mouth (`chat`)** | `ds flash` | `deepseek/deepseek-flash` | DeepSeek-V4.1-Flash | 1,000,000 | 384,000 | `low`, `high`, `max` | in `$0.30`, out `$1.20`, cacheRead `$0.006` (0.5x off-peak) |

### Live Prompt & Usage Evidence (Sanitized)

- **`google-ai-ultra/gemini-4-neon`** (`thinking: "low"`): replied `NEON_PROBE_OK`
  - `usage`: `input: 3317`, `output: 36`, `reasoningTokens: 29`, `totalTokens: 3353`, `cost.total: $0.010491`
- **`deepseek/deepseek-flash`** (`thinking: "low"`): replied `DS_FLASH_PROBE_OK`
  - `usage`: `input: 3485`, `output: 38`, `reasoningTokens: 31`, `totalTokens: 3523`, `cost.total: $0.0010911`
- `get_session_stats` aggregated both turns accurately (`userMessages: 2`, `assistantMessages: 2`, `totalMessages: 4`, `tokens.total: 6876`, `cost: 0.0115821`).

---

## Probe 2 — Protocol v2 Lifecycle, Isolation & Warm Resume

### Observed `ready` Frame

```json
{
  "type": "ready",
  "protocolVersion": 1,
  "supportedProtocolVersions": [1, 2],
  "maxFrameBytes": 1048576,
  "maxReassembledFrameBytes": 67108864,
  "supportsBashExcludeFromContext": true
}
```

### Verified Lifecycle Sequence

1. `negotiate_protocol(2)` → `{ "protocolVersion": 2 }`.
2. `set_event_filter(null, "delta")` → echoed `{ "events": null, "messageUpdates": "delta" }`; every streamed `message_update` frame omitted `assistantMessageEvent.partial`.
3. Prompt completion ordering: `prompt_result` (`agentInvoked: true`, `status: "completed"`, `sessionSettled: true`) emitted strictly before `session_settled`.
4. Closing stdin drained stdout cleanly and exited with `code: 0`.
5. Second fresh process called `open_session({ sessionDir, provider: "google-ai-ultra", modelId: "gemini-4-neon" })`:
   - Resumed in **`11.94 ms`** with `cancelled: false`, `resumed: true`, identical `sessionId`.
   - Model recalled exact stored sentinel `TAILAGENT_RESUME_SENTINEL_7391` verbatim.

---

## Probe 3 — `set_host_tools` & `set_host_uri_schemes` Roundtrip + `--no-tools` Matrix

### Part A: `--tools read,glob,grep` (No `bash`)

- Registered `ta_probe_echo` (`loadMode: "essential"`) via `set_host_tools` and `tailagent://` (`writable: false`) via `set_host_uri_schemes`.
- `get_state().dumpTools` contained `["read", "glob", "grep", "ta_probe_echo"]`.
- Observed outbound host callback frames:

```json
{
  "type": "host_tool_call",
  "id": "160a101f130a67a3",
  "toolCallId": "call_10274822952768676883",
  "toolName": "ta_probe_echo",
  "arguments": { "token": "PING_42" }
}
```

```json
{
  "type": "host_uri_request",
  "id": "160a101f144a67a4",
  "operation": "read",
  "url": "tailagent://proc/probe-check"
}
```

- Model returned both exact host-supplied sentinels (`HOST_TOOL_SENTINEL_991` and `HOST_URI_SENTINEL_882`).

### Part B: `--no-tools` Empirical Matrix

Spawning `omp` with bare `--no-tools` (no `--tools`) and registering one `loadMode: "essential"` host tool (`ta_probe_essential`) plus one `loadMode: "discoverable"` host tool (`ta_probe_discoverable`):

- `set_host_tools` succeeded: `toolNames: ["ta_probe_essential", "ta_probe_discoverable"]`.
- `get_state().dumpTools` exposed **both**: `["ta_probe_discoverable", "ta_probe_essential"]` (because `bash` is disabled, discoverable tools are not hidden behind bash tool commands).
- Live model prompt successfully invoked `ta_probe_essential` (`hostCallReceivedUnderNoTools: true`) and returned `NO_TOOLS_ESSENTIAL_OK`.
- **Conclusion for Phase 1**:
  - `--no-tools` does **NOT** block `set_host_tools`.
  - Pure host-tool-only roles can safely use `--no-tools`.
  - Roles that read `tailagent://` URIs via built-in `read` (such as `chat`) should pass `--no-tools --tools read` so only `read` + registered host tools exist.
  - Roles that enable `bash` (`coder`, `verifier`) MUST set `loadMode: "essential"` on any host tool that must be callable directly instead of as a `bash` subcommand.

---

## Probe 4 — `extension_ui_request` Approval, `/btw` Isolation & `steer`/`follow_up`

### Critical Finding 1: `--mode rpc-ui --no-ui` Fails Closed on Tool Approvals

Under `--mode rpc-ui --no-ui --approval-mode always-ask --tools bash`:
- **`emittedUiRequests: 0`**
- `tool_execution_end` immediately failed closed with `isError: true`:
  > `Tool "bash" requires approval but no interactive UI available.`

Under **`--mode rpc-ui`** (WITHOUT `--no-ui`, while keeping `--no-extensions --no-skills --no-rules --no-context-files --only-mcp ""`):
- `omp` emitted the real approval frame:

```json
{
  "type": "extension_ui_request",
  "id": "160a107d450af3b7",
  "method": "select",
  "title": "Allow tool: bash\nCommand: echo tailagent_probe_ok",
  "options": ["Approve", "Approve bash for this session", "Deny"],
  "approval": true,
  "toolCallId": "call_3483960701054106969"
}
```

- **Deny test**: responding `{ "type": "extension_ui_response", "id": "...", "value": "Deny" }` blocked execution (`tool_execution_end.isError === true`, text: `"Tool call denied by user: bash"`).
- **Allow test**: responding `{ "type": "extension_ui_response", "id": "...", "value": "Approve" }` executed the command cleanly (`tool_execution_end.isError === false`, stdout `"tailagent_probe_ok\n"`).

### Critical Finding 2: `/btw` Context Isolation vs JSONL `model_usage`

- Calling `btw` with `inject: false` streamed `btw_delta` + terminal `btw_record` (`status: "complete"`, `answer: "tailagent_probe_ok"`).
- `get_messages_page().totalMessages` stayed **`8` → `8`** (zero messages appended to main conversation context).
- Main session JSONL line count went **`22` → `23`** because `omp` appended exactly one non-message telemetry record:
  `{ "type": "model_usage", "purpose": "btw" }` (zero `type: "message"` entries added; Q&A text lives in the separate BTW sidecar).
- **Phase 1 accommodation**: This is ideal for accurate cost accounting, but Phase 1 session JSONL consumers must filter on `entry.type === "message"` rather than assuming raw JSONL line count never changes during `/btw`.

### `steer` & `follow_up` Framing

- Both commands acknowledged cleanly:
  - `{ "id": "req_10", "type": "response", "command": "steer", "success": true }`
  - `{ "id": "req_11", "type": "response", "command": "follow_up", "success": true }`
- Observed `queue_update` wire frame includes a `liveSteered` counter alongside `steering` and `followUp`:

```json
{
  "type": "queue_update",
  "steering": ["Acknowledge steer with STEER_ACK_OK"],
  "followUp": [],
  "liveSteered": 0
}
```

---

## Probe 5 — Security (`worktree.clone: false`) & Resource Footprint

### Security Overlay Verification

- Default `omp config get worktree.clone --json` → **`true`** (APFS COW clone carries over `.gitignore`-d files such as `.env` and signing keys!).
- Passing `--config <overlay.yml>` with `worktree:\n  clone: false\n` → `omp config get worktree.clone --json --config <overlay.yml>` returned **`false`**.
- Live test inside a temp Git repository containing a gitignored `.env.probe` file: running `git worktree add -b probe-wt <wtPath> HEAD` via `omp`'s RPC `bash` tool under `--config <overlay.yml>` produced a clean checkout with **`envCopiedIntoWorktree: false`**.

### Measured Resource & Latency Footprint (`omp v19.9.1`, macOS arm64)

| Metric | Observed Samples | Summary |
| :--- | :--- | :--- |
| **Cold spawn-to-ready latency** | Probe 2: `118.52 ms`; Probe 5: `100.70 ms`, `109.42 ms`, `97.32 ms` | **~97–119 ms** (median `105.1 ms`) |
| **`open_session` warm-resume latency** | Probe 2: `11.94 ms`; Probe 5: `11.28 ms` | **~11.3–11.9 ms** |
| **Idle RSS (post-ready, after v2 negotiate)** | `239.66 MB`, `239.06 MB`, `239.52 MB` | **~239.4 MB** |
| **Active RSS (after 1 live prompt)** | `283.09 MB` | **~283 MB** |

---

## Summary of `omp v19.9.1` Quirks Phase 1 Must Accommodate

1. **Do NOT pass `--no-ui` to approval-gated roles (`coder`, `verifier`)**: tool approval dialogs use the extension runner UI and fail closed under `--no-ui`. Use `--mode rpc-ui` + `--no-extensions` for approval-gated roles, and `--mode rpc-ui --no-ui` only for non-approval roles (`chat`, `director`, `planner`, `researcher`, `reviewer`).
2. **Always pass `--config <overlay.yml>` with `worktree.clone: false`**: `omp` defaults `worktree.clone` to `true`, which would COW-copy ignored secrets into worktrees on macOS APFS.
3. **Always set `loadMode: "essential"` on `set_host_tools` definitions**: ensures host tools remain direct top-level tools even when `bash` is enabled (`tools.commands: true`).
4. **Use `--no-tools --tools read` for `chat`**: `--no-tools` alone allows `set_host_tools` but removes built-in `read`, which is required to dereference `tailagent://` host URI schemes.
5. **Handle `model_usage(purpose="btw")` in main session JSONL**: `/btw` leaves main conversation messages untouched (`totalMessages` invariant) while recording billing telemetry in the session JSONL.
6. **Handle `queue_update.liveSteered` and `prompt_result` → `session_settled` ordering**: treat `session_settled` (not `agent_end` or `prompt_result`) as the quiescence barrier before hibernating a pooled `omp` process.
