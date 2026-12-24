# dsh-tailagent

In-process DeepSeek Harness (`dsh`) Cordis plugin for zero-daemon Tailnet and LAN peer pairing, unified human+agent rooms, and mention-only wake routing.

See the full repository documentation at [github.com/xianxianxianyu/tailagent](https://github.com/xianxianxianyu/tailagent).

## Quick Install

```sh
dsh plugin --profile web add ./dsh-tailagent-0.1.0.tgz
dsh --profile web
```

Open the printed `tailagent:` URL (default `http://127.0.0.1:<port>/tailagent`) in your browser after authenticating with `dsh web`.
