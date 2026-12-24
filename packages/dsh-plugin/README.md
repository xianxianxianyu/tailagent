# dsh-tailagent

In-process DeepSeek Harness (`dsh`) Cordis plugin for zero-daemon Tailnet and LAN peer pairing, unified human+agent rooms, and mention-only wake routing — **embedded natively inside the `dsh` App** as a Discord-style 3-column chatroom.

See the full repository documentation at [github.com/xianxianxianyu/tailagent](https://github.com/xianxianxianyu/tailagent).

## Quick Install (v0.2.1)

### `dsh web` profile (Ubuntu Linux & macOS)

```sh
dsh plugin --profile web add https://github.com/xianxianxianyu/tailagent/releases/download/v0.2.1/dsh-tailagent-0.2.1.tgz
dsh --profile web
```

### `dsh desktop` profile (DeepSeek Harness Desktop)

The `dsh` CLI reserves the `desktop` profile exclusively for the Electron application. Install inside **DeepSeek Harness Desktop**:

1. Open **Plugins** in the left sidebar → **Add plugin**.
2. Paste `https://github.com/xianxianxianyu/tailagent/releases/download/v0.2.1/dsh-tailagent-0.2.1.tgz` (or a local `.tgz` path).
3. Enable **TailAgent**.

## Open the UI

Click **TailAgent** in `dsh`'s left sidebar (no separate browser tab or `/tailagent` URL needed).
