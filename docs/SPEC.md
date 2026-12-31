# TailAgent `omp`-Native 系统架构规范（SPEC v1.2）

> **定位**：面向 `omp` 运行时原生设计的分布式多工作区 Agent 协同与自治编排应用规范。
> **核心哲学**：一切工作皆由底层 Session 执行；系统以 **Workdir、Session、Room** 为三大一等公民，按 **四平面解耦** 构建在巨量底层 Session 之上的**分层 Session 金字塔**，以各工作区 `.tailagent/`（`config/` + `playbooks/` + `state/`）为唯一真相源，以 **Playbook（成文法）+ Case Law（判例法）** 驱动可组合多角色编排，以 **4 组 POSIX 风格内核系统调用** 统一跨脑与跨工作区通信，以 **Kernel 自治策略门禁（Autonomy Policy Gate）+ 非阻塞 `pending_decisions`** 实现安全过夜自治与人类按需裁决。
> **核心边界**：**只读（从不确定到确定）是脑，可写（确定后落地）是手，沟通与视图消费是嘴，无状态常驻编排与触发总线是内核，UI 是纯决策薄壳。**
> **探索期策略与默认模型**：Token 预算默认设为**无限（`unlimited`）**，沿用 **4-Layer Context** 底座（L0 硬工具边界、L1 字节级稳定冻结前缀、L2 增量无自回声、L3 按需紧致工具 + 分页目录 + Playbook/Case Law 去重注入）；默认模型分配为 **嘴（`chat`）= `ds flash`（`deepseek/deepseek-flash`）**，**多脑 & 多手（`director` / `planner` / `researcher` / `reviewer` / `verifier` / `coder` / `writer` / `media`）= `neon`（`google-ai-ultra/gemini-4-neon`）**。

---

## 目录

1. [维度一：核心哲学、三大一等公民、四平面解耦与硬不变量](#1-维度一核心哲学三大一等公民四平面解耦与硬不变量)
2. [维度二：角色体系与 `omp` Harness 矩阵（Agent Taxonomy & Harnesses）](#2-维度二角色体系与-omp-harness-矩阵)
3. [维度三：Workspace Truth 分层存储、成文法与判例法（Playbooks vs Case Law）](#3-维度三workspace-truth-分层存储成文法与判例法)
4. [维度四：双层 Session 生命周期与两级脑主权（Two-Tier Brain Sovereignty）](#4-维度四双层-session-生命周期与两级脑主权)
5. [维度五：统一 Room 总线、4 组 POSIX 系统调用与自治策略门禁](#5-维度五统一-room-总线4-组-posix-系统调用与自治策略门禁)
6. [维度六：`omp` 原生协议深度适配层（Runtime Contract — Phase 0 实证版）](#6-维度六omp-原生协议深度适配层)
7. [维度七：正式 System Prompt 契约（Mouth / Brains / Hands）](#7-维度七正式-system-prompt-契约)
8. [维度八：安全、隔离、自治门禁与成本治理（Security & Governance）](#8-维度八安全隔离自治门禁与成本治理)
9. [维度九：参考工作流翻译（`overnight-autopilot` & `morning-ketchup-video`）](#9-维度九参考工作流翻译)
10. [维度十：纯 UI / 决策壳、Trade-off 拆解与演进路线](#10-维度十纯-ui--决策壳trade-off-拆解与演进路线)

---

## 1. 维度一：核心哲学、三大一等公民、四平面解耦与硬不变量

### 1.1 三大一等公民（Three First-Class Citizens）

TailAgent 整套领域模型收敛为且仅收敛为三个正交一等公民：

1. **`Workdir`（工作区，含同构 `Home`）**
   - 边界与真相归属单元。每个项目仓库是一个 `Workdir`；全局总管 **`Home`** 与项目工作区采用完全同构的目录结构与表模型（仅 `repo_path = NULL`），额外承接跨工作区 Room、全局 Playbook、全局 Trigger 与 Peer 注册表。
   - Git Worktree 不是 Workdir，而是某个 Project Workdir 下的临时独占写沙箱。
2. **`Session`（基于 `omp` 的分层执行会话）**
   - 归属于特定 `Workdir`，按职责切分为三层：**嘴（`chat`）**、**多只读脑（`director` / `planner` / `researcher` / `reviewer` / `verifier`）**、**多可写手（`coder` / `writer` / `media`）**。
   - 底层全部由真实 `omp` RPC 进程驱动，具备独立的语义生命周期与物理生命周期。
3. **`Room`（统一事件与协作总线）**
   - 人类、脑、自动化触发器之间的**唯一统一载体**。人机聊、脑脑协作、自动化触发全部抽象为同一套 `Room` + 结构化信封（`RoomEnvelope`）+ `@mention` 门控 + `NO_REPLY` + `max_hops` 规则 + 统一系统调用（`open_room` / `message` / `read_message`）：
     - **Human Room**：`Human + chat(s)`（单工作区直聊或跨项目/跨机多嘴群聊）；
     - **Brain-to-Brain Room**：脑直接跨工作区或跨角色开群协作（例如通过 `message(to: "brain:home.researcher", ...)` 或 `message(to: "brain:repo-b.director", ...)` 自动复用或创建脑脑 Room，绝不污染人类主聊天流）；
     - **Automation Room**：Trigger Engine 将确定性外部事件打包成结构化 `TriggerEvent` 信封（携带可选 `playbookId`）投递到目标或新建 Automation Room，按两级脑主权直接唤醒对应 `Home.director` 或 `Workspace.director`；Trigger Engine 本身 **0 LLM 逻辑**。

### 1.2 四平面严格解耦（Four Separated Planes）

| 平面 | 物理载体 | 唯一职责 | 绝对禁止 |
| :--- | :--- | :--- | :--- |
| **Plane 1 · Workspace Truth（工作区真相面）** | `<workdir>/.tailagent/` 与 `<home>/.tailagent/`（均严格分为 `config/`、`playbooks/` 与 `state/`） | 持久真相源：`config/` 存声明式配置与触发器，`playbooks/` 存成文法 SOP，`state/` 存 SQLite WAL（含 `case_law` 与 `pending_decisions`）、`/proc` 投影、`runs/` 过程与 `worktrees/` | 不依赖常驻内存态；不修改项目自身 `.gitignore`（通过 `<commonGitDir>/info/exclude` 自动忽略） |
| **Plane 2 · Execution Runtime & Harnesses（执行与模板面）** | `omp` 二进制 + 角色 Harness Profile + 冻结 System Prompt + 4 组 Essential 宿主系统调用 | 无状态能力执行：工具白名单、模型与思考档位、安全覆盖配置、结构化交卷契约 | **完全不知道 Trigger、调度策略或 UI 的存在** |
| **Plane 3 · Headless Core & Trigger Engine（无头内核与触发面）** | `tailagentd`（Node 24 常驻守护进程） | 独占运行时触发监听器（Cron / Interval / fswatch / Git / Webhook / `room.archived`）、Room Bus 路由与 ACL、Playbook 组合加载器、Autonomy Policy Gate、确定性 Activity Ledger、`OmpRpcProcessPool` 池化休眠与恢复、Worktree 独占写锁 | **不持有任何私有专有状态**——启动时扫描所有已注册 `.tailagent/` 目录即可重建全部内存视图；Trigger Engine 内不含任何 AI 推理逻辑 |
| **Plane 4 · Pure UI / Decision Shell（纯观察与决策壳）** | Web App / 桌面薄壳 / CLI | 观察窗口（居中聊天列 + Live Session Panel + Decision Queue + Activity Digest）+ 人类决策控制（高危审批、Plan 确认、`pending_decisions` 裁决、热 `steer`、`/btw`） | **不持有任何业务真相，不运行任何 Trigger 或轮询调度器** |

### 1.3 两刀切开 LLM 与内核边界

1. **第一刀：LLM 决策态 vs Kernel 确定性内核态**
   - 凡需要语义判断、拆解、权衡、审校、复盘的，交给 **LLM（嘴 / 多脑 / 多手）**；
   - 凡需要 100% 确定性执行、互斥锁、权限拦截、自治策略硬门禁、活动台账聚合、进程启停、文件落盘、触发监听、Room 路由、状态写入、归档索引的，交给 **`tailagentd` / Kernel 代码**。绝不依赖模型“自觉遵守”。
2. **第二刀：对话（嘴）vs 确定性收敛（只读脑）vs 副作用落地（可写手）**
   - **嘴（`chat`）**：类 Shell 前台窗口。只看压缩后的状态与归档，不对系统生命周期负责，只负责跟人和别的嘴沟通。
   - **脑（`brains`）**：**只读于业务源码，负责把“不确定”收敛为“确定”**（路由调度、Playbook 编排、调研求证、方案规划、代码盲审、结果验收）。
   - **手（`hands`）**：**可写于受控隔离区，负责把“确定”落成真实变更**（改代码、跑开发测试、写文档、做媒体产物）。

### 1.4 九条不可违背的硬不变量（Hard Invariants）

| 编号 | 不变量 | 强制执行层 | 违规后果 |
| :--- | :--- | :--- | :--- |
| **INV-1** | **真相源只在各 `.tailagent/` 磁盘与 SQLite WAL，不在任何 LLM 记忆或 `tailagentd` 内存里** | Plane 1 + Plane 3 | 任何进程重启、休眠、跨机恢复均以扫描 `.tailagent/` 重建为准（含 Run 绑定的 `playbook_id` / `autonomy_policy` 与 `pending_decisions`） |
| **INV-2** | **嘴永不吞原始日志、大段 diff 或网页原文** | Kernel + Harness | 嘴上下文常年保持低水位，不因底层海量工作膨胀 |
| **INV-3** | **一个 Worktree 同一时刻至多 1 个活跃可写手** | `workspace.db` 唯一部分索引 | 彻底杜绝并发写覆盖与脏工作区 |
| **INV-4** | **脑绝不直接修改业务代码** | `omp` 工具白名单 + Guard | 规划、调研、盲审、验收与实现物理分离 |
| **INV-5** | **盲审与验收必须与作者 Session 物理隔离** | Kernel 强制新 `sessionId` | 禁止 `reviewer`/`verifier` 复用 `coder` 或 `planner` 的上下文 |
| **INV-6** | **高危审批与不可逆副作用绝不由 LLM 自批** | Kernel Autonomy Gate + `omp --mode rpc-ui` | 所有 `extension_ui_request (approval: true)` 及 `must_pause` 不可逆动作（`merge_to_main` / `git_push` / `deploy` / `delete_data` / `external_action`）必须经人类审批或停泊至 `pending_decisions` |
| **INV-7** | **跨工作区零越权写与严格 Room ACL** | Kernel 目录边界 + RoomBus ACL | A 工作区禁止越权读写 B 工作区文件或活动账本；`chat` 严禁访问 `brain_to_brain` Room；非 Home `director` 禁止越权发 `chat:<otherWs>` 或查 `scope: "fleet"` |
| **INV-8** | **Trigger Engine 与 UI 零隐式 AI 逻辑、零私有真相** | Plane 3 + Plane 4 | 触发器只投递确定性 `TriggerEvent` 到 Room；UI 仅订阅并回传人类决策 |
| **INV-9** | **Playbook 组合策略单调更严（Monotonic Safety）** | PlaybookRegistry + AutonomyGate | 子 Playbook 永远不能削弱父 Playbook 的 `must_pause` 规则；有效 `must_pause` 为全体并集，`uses[]` 严禁循环依赖 |

---

## 2. 维度二：角色体系与 `omp` Harness 矩阵

### 2.1 工作区粒度定义

- **Project Workdir**：绑定一个 Git 主仓库（或独立项目目录），自身携带 `<workdir>/.tailagent/{config,playbooks,state}/`，拥有：
  - **1 个逻辑常驻的嘴（`chat`）**
  - **1 个按需唤醒的治理脑（`director`）**
  - **0~N 个按需唤醒的专项脑（`planner` / `researcher` / `reviewer` / `verifier`）**
  - **0~N 个按需唤醒的专项手（`coder` / `writer` / `media`）**
- **Home Workdir（同构全局总管）**：位于 `<home>/.tailagent/{config,playbooks,state}/`，`repo_path = NULL`，采用与 Project Workdir 同构的模型，并额外持有跨工作区 Room、Tier 1 全局 Playbook/Trigger、`Home.researcher` / `Home.media` 与 Tailnet Peer 注册表。
- **Git Worktree**：归属于所属 Project Workdir 的 `.tailagent/state/worktrees/wt-<run_id>/`，由 `director` 申请、Kernel 加独占写锁，专供单个 `coder` 使用，合入后清理；绝不为单个 Worktree 创建嘴。

### 2.2 九类角色与 `omp` Harness 参数矩阵（经 Phase 0 真机校准）

> 所有 `omp` 进程默认携带 `--no-extensions --no-skills --no-rules --no-context-files --only-mcp ""` 与 `--config <omp-security-overlay.yml>`（强制 `worktree.clone: false` + `secrets.enabled: "on"`）。
> 所有通过 `set_host_tools` 注入的宿主工具统一显式声明 **`loadMode: "essential"`**，确保在启用 `bash` 时仍是顶层直调系统调用。

| 角色 | 所属层 | 职责 | 默认模型 | RPC 启动模式 | 运行目录 | 工具面与宿主系统调用（均 `loadMode: "essential"`） | 审批与安全 | 交卷契约 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`chat`** | 嘴 | 人机对话、多嘴 Room 协作、查状态答疑、转交意图给 `director` | `deepseek/deepseek-flash` | `--mode rpc-ui --no-ui` | 项目主目录（只读） | `--no-tools --tools read` + `tailagent://` + `submit_intent`, `open_room`（仅 `multi_workspace`）, `message`（仅参与者非脑 Room）, `read_message`, `list_workspaces`, `list_playbooks` | 无破坏权限；禁访问 `brain_to_brain` | 自然语言回复或 `NO_REPLY` |
| **`director`** | 脑（治理） | Workdir/Home 总管：加载 Playbook+判例、编排多脑多手、脑脑通信、查活动台账、决策停泊与归档 | `google-ai-ultra/gemini-4-neon` | `--mode rpc-ui --no-ui` | 项目/Home 主目录（只读） | `--no-tools --tools read,glob,grep` + `tailagent://` + 4 组完整系统调用（通信：`open_room`/`message`/`read_message`；知识：`list_playbooks`/`load_playbook`/`query_caselaw`/`record_caselaw`；账本：`query_activity`；生命周期：`spawn_session`/`resume_session`/`steer_session`/`request_decision`/`request_plan_confirm`/`merge_and_archive`） | Kernel 硬门禁（写锁、盲审隔离、Autonomy Policy Gate、INV-7） | 结构化调度动作 + 归档/决策记录 |
| **`planner`** | 脑（规划） | 摸清代码现状，把模糊需求收敛为边界清晰、可验证的结构化 Plan | `google-ai-ultra/gemini-4-neon` | `--mode rpc-ui --no-ui` | 项目主目录（只读） | `--tools read,glob,grep,lsp` + `submit_plan` | 纯只读，禁写与 `bash` | `submit_plan`（Kernel 计算不可篡改 `plan_hash`） |
| **`researcher`** | 脑（调研） | 联网深搜、读网页/PDF/论文/文档，可被 `Home.director` 或脑脑 Room 唤起 | `google-ai-ultra/gemini-4-neon` | `--mode rpc-ui --no-ui` | 独立隔离沙箱目录 | `--tools web_search,read` + `write_research_artifact`, `submit_research` + 参与者限定 `message`/`read_message` | 与业务源码物理隔离 | `research.md` + `sources.json` + 精炼摘要 |
| **`reviewer`** | 脑（盲审） | 独立盲审 Plan 或代码 diff | `google-ai-ultra/gemini-4-neon` | `--mode rpc-ui --no-ui` | 目标 Worktree（只读） | `--tools read,glob,grep,lsp` + `tailagent://diff/...` + `submit_review` | 强隔离 `reviewerSessionId ∉ {coder, planner}` | `submit_review` 输出 `review.json` |
| **`verifier`** | 脑（验收） | 独立实跑验证命令核验所有验收标准 | `google-ai-ultra/gemini-4-neon` | `--mode rpc-ui`（无 `--no-ui`） | 目标 Worktree（源码只读） | `--tools read,glob,grep,bash` + `submit_verify` | `always-ask-cached` + 验收前后 `git HEAD/status/diff` 零污染校验 | `submit_verify` 输出 `verify.json` |
| **`coder`** | 手（编码） | 按已批准 `plan_hash` 在独占 Worktree 改代码、写测试、跑验证、修 Review | `google-ai-ultra/gemini-4-neon` | `--mode rpc-ui`（无 `--no-ui`） | **独占 Git Worktree** | `--tools read,edit,write,bash,glob,grep,ast_edit,lsp,todo` + `submit_delivery` | `always-ask-cached` + `worktree.clone: false` + `max_fix_rounds` 门禁 | 代码提交 + `delivery.json` |
| **`writer`** | 手（写作） | 长文、技术方案与结构化文档撰写 | `google-ai-ultra/gemini-4-neon` | `--mode rpc-ui` | 独立产物目录 | `--tools read,write,edit,glob` + `submit_delivery` | 产物目录白名单写入 | 落盘文档 + `delivery.json` |
| **`media`** | 手（媒体） | 幻灯片、字幕、配音、MP4 视频渲染与帧驻留自检（如晨间简报视频） | `google-ai-ultra/gemini-4-neon` | `--mode rpc-ui` | 独立产物目录 | `--tools read,write,eval` + `submit_media` | 产物目录白名单写入 + 可降级 fallback | `submit_media`：`{ summary, artifactUris[], primaryVideoUri?, slideCount?, verifiedHold?, fallbackReason? }` |

---

## 3. 维度三：Workspace Truth 分层存储、成文法与判例法

### 3.1 成文法 vs 判例法（Statutory Law vs Judicial Precedent）

TailAgent 将组织知识严格解耦为两个正交层次，拒绝把“工作流编排剧本”与“历史踩坑教训”混为一谈：

| 维度 | **Playbook（成文法 · Statutory Law）** | **Case Law（判例法 · Judicial Precedent）** |
| :--- | :--- | :--- |
| **物理载体** | `<workdir>/.tailagent/playbooks/<id>.md` 与 `<home>/.tailagent/playbooks/<id>.md`（YAML frontmatter + Markdown SOP） | `workspace.db`（及归档库）`case_law` 表（含可选 `playbook_id` 列与 `(case_id, run_id)` 命中去重） |
| **演化方式** | 演绎式、显式声明、人工/版本控制可审阅 | 归纳式、从真实运行复盘沉淀（`symptom -> rule_md`，`hits >= 3` 自动编译为 TTSR 规则） |
| **核心内容** | `id`, `title`, `description`, `scope` (`home` \| `workspace`), `triggers[]`, `uses[]`, `participants[]`, `artifact_contract`, `autonomy_policy` (`auto_approve`, `must_pause`, `max_fix_rounds`) + Markdown 步骤 SOP | 特定故障症状、触发根因、规避铁律、关联 `playbook_id`、累计命中次数 |
| **运行时耦合** | `load_playbook(id)` 递归展开 `uses[]`（循环检测 `PLAYBOOK_CYCLE_DETECTED`、最大深度 5）并取 `must_pause` 并集（单调更严） | `load_playbook(id)` 自动按 `playbook_id = id` 与工作区高命中先例查询 Top-K 去重判例并随 SOP 一并返回 |

> **运行时效果**：当 `director` 调用 `load_playbook("overnight-autopilot")` 时，Kernel 一次性返回 `{ playbook, composedStepsMd, effectiveAutonomyPolicy, resolvedUses, matchedCaseLaw }`——脑既拿到了“这场仗怎么打（成文法）”，又拿到了“过去打这场仗踩过哪些坑（判例法）”。

### 3.2 目录布局（Project Workdir 与 Home Workdir 同构）

```text
<workdir>/
├── .git/info/exclude                    # Kernel 自动追加 ".tailagent/" 与 ".tailagent/state/"，绝不污染项目 .gitignore
└── .tailagent/
    ├── config/                          # 【轻量声明式规范】
    │   ├── workspace.json               # workdir 元数据：id, slug, defaultBranch, modelOverrides, concurrencyCap
    │   ├── harnesses/
    │   │   └── omp-security-overlay.yml # 强制 worktree.clone: false + secrets.enabled: "on"
    │   ├── automations/                 # Tier 2 仓库级 Trigger 规则（含可选 playbook_id，0 AI 逻辑）
    │   │   └── *.yml | *.json
    │   └── caselaw/                     # 导出的 TTSR 规则 (.omp/rules/*.md)
    ├── playbooks/                       # 【Tier 2 仓库级成文法 Playbooks】
    │   └── <id>.md                      # YAML frontmatter + Markdown SOP
    └── state/                           # 【重运行时态】默认通过 .git/info/exclude 忽略
        ├── workspace.db                 # SQLite WAL：sessions, runs, worktrees, plans, artifacts, rooms, automations, archive, case_law, pending_decisions
        ├── proc/                        # 实时运行态投影（仅 Kernel 写，Chat/Director 只读）
        │   ├── locks.json
        │   ├── approvals/pending/<approval_id>.json
        │   └── sessions/<session_id>.json
        ├── worktrees/wt-<run_id>/
        ├── runs/<run_id>/               # intent.md, plan.json, delivery.json, review.json, verify.json, artifacts/, sessions/
        └── chat/

<home>/.tailagent/                       # 【同构 Home Workdir + 全局注册表】
├── config/
│   ├── workspace.json                   # kind: home, repo_path: null
│   ├── registry.json                    # 已注册本地 Project Workdir 列表 + Tailnet Peer 列表
│   ├── harnesses/
│   ├── automations/*.yml|*.json         # Tier 1 舰队/个人生命周期 Trigger（归属 Home.director）
│   └── caselaw/
├── playbooks/                           # 【Tier 1 舰队级成文法 Playbooks】如 overnight-autopilot.md, morning-ketchup-video.md
└── state/
    ├── workspace.db                     # Home DB + 跨工作区 Room / Global Trigger / Global Case Law / Pending Decisions
    ├── proc/
    ├── runs/
    └── chat/
```

### 3.3 核心 SQLite WAL 表结构升级（v1.2 增量）

在 v1.1 的核心表基础上，v1.2 幂等演进（`PRAGMA table_info(...)` 检测后按需 `ALTER TABLE`）新增与增强：

```sql
-- 1. case_law 增加 playbook_id 维度与索引（支持按 Playbook 精准注入判例）
ALTER TABLE case_law ADD COLUMN playbook_id TEXT;
CREATE INDEX IF NOT EXISTS idx_case_law_playbook ON case_law(playbook_id);

-- 2. runs 持久化绑定的 playbook_id、autonomy_policy_json 与 fix_rounds（重启不丢门禁）
ALTER TABLE runs ADD COLUMN playbook_id TEXT;
ALTER TABLE runs ADD COLUMN autonomy_policy_json TEXT;
ALTER TABLE runs ADD COLUMN fix_rounds INTEGER NOT NULL DEFAULT 0;

-- 3. automations 持久化 playbook_id（TriggerEvent 显式携带唤醒剧本）
ALTER TABLE automations ADD COLUMN playbook_id TEXT;

-- 4. room_messages 支持 reply_to 线程引用
ALTER TABLE room_messages ADD COLUMN reply_to TEXT;

-- 5. pending_decisions 非阻塞人类决策停泊表
CREATE TABLE IF NOT EXISTS pending_decisions (
  id TEXT PRIMARY KEY,
  workspace_slug TEXT NOT NULL,
  run_id TEXT,
  room_id TEXT,
  playbook_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN (
    'plan_confirm', 'merge_to_main', 'git_push', 'deploy',
    'delete_data', 'external_action', 'retry_exhausted', 'product_choice'
  )),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  pick TEXT,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  risk TEXT,
  options_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  chosen_option TEXT,
  resolution_note TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_pending_decisions_status ON pending_decisions(status, created_at);
CREATE INDEX IF NOT EXISTS idx_pending_decisions_workspace ON pending_decisions(workspace_slug, status);
```

### 3.4 虚拟 URI 访问契约（`set_host_uri_schemes`）

Kernel 通过 `omp` 原生 `set_host_uri_schemes` 注册只读 `tailagent://` 协议，供各角色通过标准 `read` 工具按需拉取（L3 Pull-on-Demand）：

- `tailagent://proc/workspace/<slug>` → 本工作区活跃 Session 列表、锁、待审批队列、最近 Run
- `tailagent://proc/session/<id>` → 单 Session 实时状态、Todo、最近人工介入记录
- `tailagent://room/<room_id>/tail?limit=20` → Room 最近结构化信封分页拉取（强制 INV-7 ACL）
- `tailagent://run/<run_id>/manifest` → 工单全局索引（intent / plan / research / review / verify 摘要与产物路径）
- `tailagent://artifact/<id>` → 按需读取指定落盘产物（强路径 containment 校验）
- `tailagent://archive/search?q=...` → 检索历史归档结论
- `tailagent://caselaw/query?q=...` → 检索去重后的 Case Law 判例

---

## 4. 维度四：双层 Session 生命周期与两级脑主权

### 4.1 两级脑主权（Two-Tier Brain Sovereignty — Same Room Mechanism）

所有自动化与 Playbook 编排共享**同一套 RoomBus + TriggerEngine 机制**，按归属划分为两级主权，既支撑跨仓库舰队级编排，又避免单点瓶颈并保证仓库跨节点可移植：

1. **Tier 1 · 舰队 / 个人生命周期级（`<home>/.tailagent/playbooks/` & `<home>/.tailagent/config/automations/`）**
   - **主权者**：`Home.director`。
   - **场景**：`overnight-autopilot`（跨项目过夜巡航）、`morning-ketchup-video`（晨间全舰队视频简报）、跨仓库版本发布、跨项目 Case Law 归纳综合。
   - **协作机制**：Home Trigger 触发后投递携带 `playbookId` 的 `TriggerEvent` 到 Home Automation Room，唤醒 `Home.director`；`Home.director` 通过 `open_room` 或 `message(to: "brain:<ws>.director", ...)` 邀请目标 `Workspace.director`s 以及 `Home.researcher` / `Home.media` 分工协作，但绝不越权直接改写任何项目仓库代码。
   - **命名空间防劫持**：`scope: "home"` 的 Playbook ID 不可被项目工作区同 ID 文件劫持（除非显式使用作用域前缀 `workspace:<slug>/<id>`）。
2. **Tier 2 · 仓库自治级（`<repo>/.tailagent/playbooks/` & `<repo>/.tailagent/config/automations/`）**
   - **主权者**：该仓库自身的 `Workspace.director`。
   - **场景**：CI 失败自修、PR 盲审、依赖升级、文档同步、单仓库回归测试。
   - **协作机制**：仓库内 Trigger 触发后直接在所属 `workspace.db` 创建/路由本地 Automation Room 并直接唤醒 `<repo>.director`（附带 `playbookId`），**绝不绕道 `Home.director`**。当该仓库迁移到其他节点或分享给团队时，`.tailagent/playbooks/` 与 `.tailagent/config/automations/` 随仓库原地生效。

### 4.2 双层 Session 生命周期（Semantic vs Physical）

- **语义生命周期（由 `director` Brain 主导）**：
  `planned → active → under_review → verified → archived`（分支状态：`waiting_human`、`changes_req`、`abandoned`）。
  - 同一分支续修 review 意见 → `resume_session`（受 `max_fix_rounds` 硬上限保护）；
  - 新功能或上下文污染 → `spawn_session`；
  - `reviewer` / `verifier` → Kernel 硬性强制 brand-new Session（INV-5）。
- **物理生命周期（由 `OmpRpcProcessPool` 托管）**：
  `cold → spawning → running ⇄ idle → hibernated → spawning (open_session ~12ms)`；异常退出经 `--restore` 恢复。
  - `chat` 15m 休眠、`director` 5m 休眠、`coder` 10m 休眠、`planner`/`researcher`/`reviewer`/`verifier` 交卷即休眠。
- **人工直连插话同步（Panel Direct Steer / Decision Resolve）**：
  人类在 Panel 直接 `steer`、`resolveApproval` 或裁决 `pending_decisions` 时，立即生效并写入 `human_interventions`，下次唤醒 `director` 时自动作为 L2 增量前缀注入，保证脑视图永不失步。

---

## 5. 维度五：统一 Room 总线、4 组 POSIX 系统调用与自治策略门禁

### 5.1 四组正交 POSIX 风格宿主系统调用（全部 `loadMode: "essential"`）

彻底淘汰零散的 `room_post` / `open_brain_room` 等旧接口，收敛为 **4 组正交、可组合的内核系统调用**：

| 系统调用组 | 工具列表 | 可用角色 | 语义与内核强制保障 |
| :--- | :--- | :--- | :--- |
| **1. Communication（100% RoomBus + SQLite 驱动）** | `open_room(name, kind, participants, maxHops?)`<br>`message(to, body, mentions?, kind?, reply_to?)`<br>`read_message(room_id, since_seq?, limit?, kind?)` | `director`（全地址）<br>`chat`（受限）<br>`researcher`（仅参与者 Room） | - **`to` 类型化寻址**：<br>  - `room:<id>`：校验参与者资格 + INV-7 ACL（`chat` 严禁访问 `brain_to_brain`），传播当前 turn `hopCount` 防绕过 `max_hops`；<br>  - `brain:<ws>.<role>`（仅 `director`）：解析目标脑/手 Session（如 `home.researcher`、`repo-a.director`），**确定性查找并复用**活跃 `brain_to_brain` Room 或新建之，通过 RoomBus 投递并传播 `hopCount`；<br>  - `chat:<ws>`（仅 `director`）：投递结构化消息到目标工作区直聊 Room（仓库 `director` 仅限本仓库 `chat:<ownSlug>`，`Home.director` 可投递任意已挂载工作区）；<br>- **`read_message`**：按单调递增 `seq` 游标分页（返回 `{ messages, nextSeq, hasMore }`），支持按 `kind` 过滤，同样强执行 INV-7 ACL。 |
| **2. Knowledge（成文法 + 判例法）** | `list_playbooks(workspace?)`<br>`load_playbook(id, workspace?)`<br>`query_caselaw(query?, playbook_id?, limit?)`<br>`record_caselaw(caseId, runId, patternTitle, symptom, ruleMd, playbookId?)` | `director`（全部）<br>`chat`（仅 `list_playbooks`） | - `load_playbook` 递归解析 `uses[]`（循环检测 `PLAYBOOK_CYCLE_DETECTED`，深度上限 5），合并最严 `effectiveAutonomyPolicy`，并自动附带 `playbook_id` 匹配与高命中 Top-K 去重判例；<br>- `record_caselaw` 按 `(case_id, run_id)` 幂等去重计数，`hits >= 3` 可导出 TTSR 规则。 |
| **3. Deterministic Activity Ledger（零幻觉活动台账）** | `query_activity(since, scope?, workspace_slugs?)` | `director`（`Home.director` 支持 `fleet`，仓库 `director` 仅限本工作区）+ HTTP `/api/activity` | 直接查询 SQLite `runs` / `artifacts` / `pending_decisions` 与落盘 `delivery.json` / `review.json` / `verify.json`，返回 100% 有据可查的确定性 JSON：`{ windowStart, windowEnd, workspaces[], runs[{ runId, workspaceSlug, title, status, playbookId, commits[], changedFiles[], reviewVerdict, blockingIssuesFixed, verifyVerdict, artifacts[], updatedAt }], pendingDecisions[], totals }`。 |
| **4. Lifecycle & Human Decisions（会话与决策）** | `spawn_session`、`resume_session`、`steer_session`<br>`request_decision`、`request_plan_confirm`、`merge_and_archive` | `director` | - `spawn_session` 强制 INV-3/4/5 与已批准 `plan_hash` 校验；<br>- `resume_session` 受 `max_fix_rounds` 门禁保护；<br>- `request_plan_confirm` 与 `merge_and_archive` 受 Autonomy Policy Gate 强制裁决；<br>- `request_decision` 允许脑主动向 `pending_decisions` 停泊需人类拍板的产品/架构选择题。 |

### 5.2 Kernel 强制自治策略门禁与非阻塞 `pending_decisions`

Playbook 在 YAML frontmatter 中声明 `autonomy_policy`：

```yaml
autonomy_policy:
  auto_approve:
    - plan_confirm
    - worktree_edit
    - run_tests
  must_pause:
    - merge_to_main
    - git_push
    - deploy
    - delete_data
    - external_action
  max_fix_rounds: 3
```

内核 `AutonomyPolicyGate` 执行以下硬规则（绝不依赖 LLM 提示词自觉）：

1. **可逆操作过夜自治**：若 Run 绑定的 `autonomy_policy.auto_approve` 包含 `"plan_confirm"` 且 `must_pause` 不包含 `"plan_confirm"`，同时该 Plan 严格局限于隔离 Worktree 内的可逆代码与产物操作，`request_plan_confirm` 由内核自动锁定 `plan_hash` 并放行 `coder`，无需阻塞等待人类夜间点击。
2. **不可逆副作用硬拦截并停泊（Non-Stalling Waiting Calls）**：当 `merge_and_archive`（对应动作 `"merge_to_main"`）或任何受控不可逆动作（`"git_push"`, `"deploy"`, `"delete_data"`, `"external_action"`）命中 `must_pause`，或者 `coder` 返修轮次超过 `max_fix_rounds`（触发 `"retry_exhausted"`）时：
   - Kernel **硬阻断**该不可逆副作用（不合并主分支、不删 worktree、不抛致命异常中断编排）；
   - 确定性写入一条 `pending_decisions` 记录：`{ id, workspaceSlug, runId, roomId, playbookId, kind, title, summary, pick, evidence[], risk, options[], status: "open" }`；
   - 通过 EventBus/SSE 广播 `decision.created`，并向源 Room（及 Home 直聊）投递结构化决策卡片通知；
   - 向调用脑返回 `{ ok: true, parked: true, status: "parked_for_human", decisionId }`——**脑不卡死、不崩溃，立即继续推进队列中的下一个任务**。
3. **人类醒后批量裁决**：人类通过 UI 或 `POST /api/decisions/:id/resolve` 提交 `{ option, note? }`，Kernel 校验选项合法性、更新 `pending_decisions` 状态、广播 `decision.resolved` SSE 事件，并将裁决写入关联 Run 的 `human_interventions` 审计链。

---

## 6. 维度六：`omp` 原生协议深度适配层

`tailagentd` 通过 `OmpRpcClient` / `OmpRpcProcessPool` 统一封装 `omp v19.9.1+`（详见 [`docs/PHASE0-PROBE-REPORT.md`](./PHASE0-PROBE-REPORT.md)）：

| TailAgent 需求 | `omp v19.9.1` 实证能力 | 适配规范 |
| :--- | :--- | :--- |
| 双向流控与无损事件流 | `--mode rpc-ui`（审批角色）或 `--mode rpc-ui --no-ui`（只读角色）+ `negotiate_protocol(2)` | 启用 `set_event_filter(null, "delta")`；严格在 `session_settled` 后触发空闲休眠 |
| 宿主系统调用零端口注入 | `set_host_tools` | 统一声明 `loadMode: "essential"`；纯宿主工具/只读角色配合 `--no-tools --tools read,...` |
| 状态与归档按需只读 | `set_host_uri_schemes` | 注册只读 `tailagent://` 虚拟协议，接入标准 `read` 工具 |
| 审批与交互式表单 | `extension_ui_request` / `extension_ui_response` + `ask` | 需工具审批的角色（`coder`/`verifier`/`writer`/`media`）绝不传 `--no-ui` |
| 实时纠偏与零污染旁路 | `steer` / `btw` | `/btw` 仅写 `model_usage(purpose="btw")` 不污染主消息流，读取 JSONL 按 `type === "message"` 过滤 |
| 安全隔离与热恢复 | `--config` 叠加 `worktree.clone: false` + `secrets.enabled: "on"` + `open_session` (~12ms) | 阻止 COW 拷贝 `.env`，休眠唤醒毫秒级无感恢复 |

---

## 7. 维度七：正式 System Prompt 契约

> 原则：L1 冻结前缀保持字节级稳定（零动态时间戳），短、硬、无废话；工具与边界由 Kernel 硬性强制。

- **`chat`**：只读 `/proc`、`tailagent://archive/...`、`list_workspaces`、`list_playbooks`；意图转交走 `submit_intent`；多嘴 Room 协作走 `open_room(kind: "multi_workspace")` / `message(to: "room:<id>")` / `read_message`，无新增实质内容输出 `NO_REPLY`。
- **`director`**：先查 `/proc` 与注入的 `human_interventions`，有适用剧本时先调 `load_playbook(id)` 一次性获取组合 SOP + `effectiveAutonomyPolicy` + 历史 `matchedCaseLaw`；跨脑协作统一走 `message(to: "brain:<ws>.<role>", ...)` 与 `read_message`；向人类汇报走 `message(to: "chat:<ws>", ...)`；复盘统计统一走 `query_activity` 杜绝幻觉；遇到需人工拍板的不可逆/产品抉择走 `request_decision` 或接受内核 `parked_for_human` 返回并继续下一个任务。
- **`planner` / `researcher` / `reviewer` / `verifier` / `coder` / `writer` / `media`**：各自保持聚焦的 `submit_plan` / `submit_research` / `submit_review` / `submit_verify` / `submit_delivery` / `submit_media` 结构化交卷契约。

---

## 8. 维度八：安全、隔离、自治门禁与成本治理

1. **目录与数据隔离**：`worktree.clone: false`、`.git/info/exclude` 零污染 `.gitignore`、`researcher` 独立沙箱、所有文件读写与静态资源严格 `realpath` containment 校验。
2. **密钥与审批防线**：`secrets.enabled: "on"` 可逆脱敏、`always-ask-cached` 原生审批、不可逆操作双保险（执行层审批 + 内核 Autonomy Policy Gate）。
3. **跨工作区与跨角色 ACL（INV-7）**：`chat` 物理隔离于 `brain_to_brain`；非 Home `director` 禁止越权查询 `fleet` 活动台账或向其他工作区 `chat:` 发消息；Room 通信强传播 `hopCount` 并在 `max_hops` 处硬熔断。
4. **成本遥测**：探索期 `tokenBudget = unlimited`，全量记录 `token_in`/`token_out`/`cost_usd` 至 SQLite，依托 4-Layer Context 与进程休眠 TTL 控内存（单 Workdir 活跃手上限默认 3）。

---

## 9. 维度九：参考工作流翻译

### 9.1 `/poteto-mode` → Tier 1 Playbook `overnight-autopilot`

```markdown
---
id: overnight-autopilot
title: Overnight Autopilot
description: Execute queued coding tasks across mounted repositories overnight in isolated worktrees, pausing only on irreversible merges or exhausted retries.
scope: home
triggers:
  - cron:0 23 * * *
  - manual
uses:
  - safe-coding-cycle
participants:
  - home.director
  - workspace.director
artifact_contract: "Each completed run persists plan.json, delivery.json, review.json, verify.json; blocked merges park a pending_decision."
autonomy_policy:
  auto_approve:
    - plan_confirm
    - worktree_edit
    - run_tests
  must_pause:
    - merge_to_main
    - git_push
    - deploy
    - delete_data
    - external_action
  max_fix_rounds: 3
---
1. Call `load_playbook("overnight-autopilot")` to inherit effective policy and past overnight case law.
2. Inspect queued work across target workspaces and dispatch each task via `message(to: "brain:<ws>.director", ...)`.
3. Each `Workspace.director` runs `planner` -> auto-locked reversible plan -> `coder` (isolated worktree) -> blind `reviewer` + `verifier`.
4. If review/verify fails, `resume_session` on `coder` up to `max_fix_rounds`; exceeding it parks `retry_exhausted` into `pending_decisions` and advances to the next task.
5. When review & verify pass, call `merge_and_archive`; Kernel Autonomy Gate intercepts `merge_to_main`, parks a `pending_decisions` card with diff/verdict evidence, and returns `parked_for_human` so the queue continues cleanly overnight.
```

### 9.2 `/ketchup-video` → Tier 1 Playbook `morning-ketchup-video`

```markdown
---
id: morning-ketchup-video
title: Morning Ketchup Video Briefing
description: Synthesize a zero-hallucination morning video briefing from deterministic overnight activity logs, render MP4 slides/subtitles via Home.media, verify frame hold, and deliver to Home.chat with safe fallback.
scope: home
triggers:
  - cron:0 8 * * *
  - manual
uses: []
participants:
  - home.director
  - home.media
artifact_contract: "activity-digest.json + briefing.mp4 (or briefing.md fallback) + submit_media verification record."
autonomy_policy:
  auto_approve:
    - plan_confirm
    - render_media
  must_pause:
    - external_action
    - delete_data
  max_fix_rounds: 2
---
1. `Home.director` wakes from the 08:00 Tier 1 Automation Room (`playbookId: "morning-ketchup-video"`).
2. `Home.director` calls `query_activity(since: "<last_12h_iso>", scope: "fleet")` to obtain grounded runs, commits, review catches, artifact URIs, and open `pending_decisions` (0 hallucination).
3. `Home.director` composes a concise storyboard grounded strictly in the returned ledger and delegates rendering to `Home.media` (`spawn_session(role: "media")` or `message(to: "brain:home.media", ...)`).
4. `Home.media` renders slide deck + timed subtitles + MP4 into `runs/<run_id>/artifacts/`, runs a frame-hold verifier checking each slide holds long enough for its subtitle duration, and calls `submit_media({ summary, artifactUris, primaryVideoUri, slideCount, verifiedHold, fallbackReason? })`.
5. If video rendering or frame-hold verification fails (e.g., missing ffmpeg/codec), `Home.media` falls back deterministically to a Markdown + PNG slide digest (`fallbackReason` populated).
6. `Home.director` delivers the final media URI + concise open `pending_decisions` action list to `message(to: "chat:home", ...)`.
```

---

## 10. 维度十：纯 UI / 决策壳、Trade-off 拆解与演进路线

### 10.1 Pure UI / Decision Shell & Daemon HTTP/SSE 面

Plane 4 保持极简两列架构（居中 `800px` 聊天列 + 右侧 Live Session Panel），通过 `tailagentd` HTTP + SSE 消费全部真相：

- 核心读/写接口：`/api/workspaces`、`/api/rooms`、`/api/panel`、`/api/sessions/:id`、`/api/approvals`、`/api/plans`、`/api/runs/:id/manifest`、`/api/artifacts/:id`、`/api/archive/search`、`/api/automations`；
- **v1.2 新增自治与知识接口**：
  - `GET /api/playbooks`（可选 `?workspace=<slug>`）
  - `GET /api/playbooks/:id`（可选 `?workspace=<slug>`，返回组合 SOP + `effectiveAutonomyPolicy` + `matchedCaseLaw`）
  - `GET /api/decisions`（可选 `?status=open|all&workspace=<slug>`）
  - `POST /api/decisions/:id/resolve`（`{ option, note? }`，校验合法选项、广播 `decision.resolved` SSE 并记入人工介入审计）
  - `GET /api/activity`（`?since=<iso>&scope=fleet|workspace&workspace=<slug>`，零幻觉活动台账）
- SSE `/api/events` 统一推送会话流、审批、Plan、Room、Trigger 以及 `decision.created` / `decision.resolved` 事件。

### 10.2 演进路线

- **Phase 0（已完成）**：SPEC v1.1 + Monorepo 骨架 + 5 组 `omp v19.9.1` 真机探针。
- **Phase 1（已完成）**：单机多工作区内核与守护闭环（Plane 1/2/3、RoomBus、TriggerEngine、PyramidOrchestrator）。
- **Phase 2（已完成）**：Muse/Dot 纯 UI 决策壳（`packages/web` 居中聊天列 + Live Session Panel + 下钻详情/审批/热 `steer`/`/btw`）。
- **Phase 3A（当前阶段 — SPEC v1.2）**：Playbook / Case Law 严格分离与组合加载、两级脑主权、4 组 POSIX 风格 Room 系统调用全面切换、Kernel Autonomy Policy Gate + 非阻塞 `pending_decisions`、零幻觉 `query_activity` 台账与对应 HTTP/SSE 端点。
- **Phase 3B（后续）**：UI 决策队列卡片与 Playbook/Activity 面板集成、Tailnet P2P 跨机 Mesh 与 `omp session pack/unpack` 热移交、TTSR 规则自动导出编译。
