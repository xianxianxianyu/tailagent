# TailAgent (`omp`-Native)

> **Layered Session Pyramid** · **Read-Only Brains (Uncertainty → Certainty)** · **Writable Hands (Isolated Execution)** · **Linux-Style `/proc` + Artifact FS + Archive DB**

TailAgent is an `omp`-native, multi-workspace agent orchestration application. It builds a layered Session Pyramid over `omp --mode rpc-ui` (Protocol v2) so a human can steer massive parallel agent execution through a small number of clean foreground chat windows and a live `Agent × Workdir × Session × Task` panel.

> **History**: The original in-process DeepSeek Harness (`dsh`) plugin edition has been renamed and archived at [`xianxianxianyu/dsh-tailagent`](https://github.com/xianxianxianyu/dsh-tailagent).

## Architecture Specification

- **[`docs/SPEC.md`](docs/SPEC.md)** — Full 10-dimension architecture specification (hard invariants, 8-role `omp` harness matrix, `/proc` + `runs/` + SQLite WAL archive schema, semantic vs. physical session lifecycles, multi-workspace Room A2A protocol, `omp` Protocol v2 contract, System Prompt contracts, security/approval governance, Live Session Panel UI spec, and trade-offs).
- **[`docs/diagrams/arch-pyramid.mmd`](docs/diagrams/arch-pyramid.mmd)** — 4-layer architecture & Session Pyramid Mermaid source.
- **[`docs/diagrams/pipeline-flow.mmd`](docs/diagrams/pipeline-flow.mmd)** — End-to-end execution, blind review, and verification pipeline Mermaid source.
