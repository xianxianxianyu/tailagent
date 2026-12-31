# TailAgent (`omp`-Native)

> **Three First-Class Citizens (`Workdir` · `Session` · `Room`)** · **Four Separated Planes** · **Read-Only Brains (Uncertainty → Certainty)** · **Writable Hands (Isolated Execution)**

TailAgent is an `omp`-native, multi-workspace agent orchestration application built on Node 24+ TypeScript. It separates Workspace Truth (`.tailagent/{config,state}`), Execution Harnesses (`omp v19.9.1+` RPC Protocol v2), a stateless Headless Core & Trigger Engine (`tailagentd`), and a Pure UI / Decision Shell (`packages/web`).

> **History**: The original in-process DeepSeek Harness (`dsh`) plugin edition has been renamed and archived at [`xianxianxianyu/dsh-tailagent`](https://github.com/xianxianxianyu/dsh-tailagent).

## Monorepo Layout

- `packages/kernel` — Shared v1.1 domain types (`Workdir`, `Session`, `Room`, `TriggerSpec`, `HarnessProfile`) and reusable `OmpRpcClient` (Protocol v2).
- `packages/daemon` — `tailagentd` headless core & Trigger Engine skeleton.
- `packages/web` — Pure UI / Decision Shell placeholder (Phase 2 Vite + React).
- `tests/phase0-omp-probes.test.mjs` — 5 empirical real-binary `omp v19.9.1` contract probes.

## Commands

```bash
pnpm run typecheck     # Typecheck all workspace packages (tsc --noEmit)
pnpm run test:probes   # Run Phase 0 real omp contract probes
```

## Documentation

- **[`docs/SPEC.md`](docs/SPEC.md)** — Full 10-dimension architecture specification (**v1.1**).
- **[`docs/PHASE0-PROBE-REPORT.md`](docs/PHASE0-PROBE-REPORT.md)** — Empirical Phase 0 `omp v19.9.1` contract probe report (exact wire frames, model IDs, latencies, RSS, and protocol quirks).
- **[`docs/diagrams/arch-pyramid.mmd`](docs/diagrams/arch-pyramid.mmd)** — Four Separated Planes & Session Pyramid Mermaid source.
- **[`docs/diagrams/pipeline-flow.mmd`](docs/diagrams/pipeline-flow.mmd)** — Unified Room Bus, Trigger Engine, and end-to-end execution/review/verification pipeline Mermaid source.
