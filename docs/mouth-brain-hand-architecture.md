# TailAgent 下一代「嘴-脑-手」架构设计

> **基线版本**：TailAgent `v0.3.2`（`94780c1`）  
> **实证环境**：`moyu playbook`（26 个离线 Playbook，6 大类别）、`agy` CLI（`gemini-4-neon-high` / `agy server` / `stream-json` / `agy acp` / `agy conversations`）  
> **文档范围**：架构设计与分阶段落地编排，不修改业务代码；第三章给出唯一推荐方案，第四章给出分阶段落地实施计划与工程编排。

---

## 第一章：原始想法与核心诉求整理

本设计围绕将两端本地工程能力接入 TailAgent 多机协作网络展开，原始想法与待决问题整理如下：

1. **能力移植与架构定位（替代旧 AgentNet）**  
   将两端 `moyu cli`（`pstack` 与自定义 skills playbooks）能力移植接入 `dsh` / `tailagent`，替代原先多个 bot 共用同一 workspace 易发生写冲突的 `AgentNet` 模式，延续「嘴-脑-手」三层职责分离。

2. **三角色与默认模型配置**
   - **嘴（主 Agent / 交互面）**：运行于 `dsh` App 内的轻量快模型（DeepSeek Flash，落地映射为 `dsh` 快速非思考模型，例如 `deepseek-chat` 或可配置的 `mouthModel`），负责低延迟对话、需求对齐与草拟任务单，与当前 `packages/dsh-plugin/src/wake.ts` 直接挂载重型 `standard` 编程预设的做法解耦。
   - **脑（调度与资产治理 Agent）**：调用 `agy` CLI 的 `gemini-4-neon-high`（Gemini Neon High），掌握本机 `moyu` Playbook 索引、Project 池、Workspace 池、Session 池与 Task 池。
   - **手（执行 Agent）**：各端可插拔 Agent CLI，首版默认 `agy` CLI 的 `gemini-4-neon-high`，架构上保留接入其他 CLI（如 `dsh`、`codex`、`claude`）的统一扩展接口。

3. **Room 绑定 Workspace**  
   创建房间时或建房后，可按本地目录为 Room 绑定一个或多个 Workspace。常规绑定指向 `main` 分支所在主目录；当任务需要改动代码时，允许 Agent 按需自动派生 `git worktree` 子 Workspace。

4. **核心人机协作 Pipeline（Task Markdown Panel）**  
   - 嘴模型将「用户需求 + 匹配的 Playbook skills prompt」合成为一份独立的 Task Markdown，在专属 Panel 中呈现；
   - 用户可在 Panel 内直接确认派发、手工编辑内容，或继续在聊天流中口头要求嘴模型迭代改写并刷新 Panel 版本；
   - 仅当用户显式确认后，嘴模型才将 Task 派发给脑模型；脑模型结合 Task Prompt、所管理的 Workspace 及该 Workspace 下记录的 Worker Session，决定复用已有 Session 还是新建 Session，再交给手模型执行。

5. **Playbook 驱动的分支策略与资产维护**  
   - 只读调研、Bug 初步分析等无写副作用的 Playbook 直接在 `main` 分支执行；代码修改类 Playbook 必须派生独立分支与 Worktree；
   - 脑模型按设备维度维护 `Project List → Workspace List → Session Pool`，并定期在 Project 层执行陈旧 Worktree 回收与已完成 Task 合并。

6. **UI 信息架构升级诉求**  
   当前 `packages/dsh-plugin/src/client/components/SidebarPane.tsx` 将自身身份、SSE/Tailnet/LAN 隐身徽章、房间列表、加入入口、配对码、待审批、已配对、已发现、墓碑记录全部平铺在 260px 左栏内。目标是拆分为 **Room 主页面 + 独立子页面**，并将低频设置与连接状态收口进设置入口。

7. **两个明确待决的设计问题**（第三章 3.1 节给出明确裁决与论证）
   - **Q1**：手模型应当直接在目标 Workspace 文件夹内启动独立 `agy` 进程，还是以脑模型的 `subagent` 方式启动？
   - **Q2**：Room 页面是否应升级为 Room + Machine 混合 Dashboard，直观呈现各机器在跑的 Task 与脑模型运行状态？

---

## 第二章：基于真实 `moyu` Playbook 的五大常见场景推演与架构需求

实时调用 `moyu playbook list` 可见本地离线目录共 **26 个 Playbook**，覆盖 6 个类别：`understand`（6）、`debug`（5）、`build`（3）、`design`（2）、`verify`（3）、`autopilot`（7）。以下选取 5 个正交的高频场景逐一推演，提炼底层必须满足的硬性架构需求。

### 场景 1 · 只读源码调研与方案权衡（`investigation` / `quick-research`）

**真实 Playbook 锚点**：`investigation` 明确为只读调研（不修改文件、不走 `architect` 与 PR 流程；若调研后需要改代码，必须退回重新路由至 `bug-fix` 或 `feature`）；`quick-research` 通过单命令 `moyu search` 完成多源并行速查与 GitHub 顶项核验，不创建 `brief.md`、`outline.md` 或报告目录，以动态差异化对比表收尾。

- **触发话术与 Task Markdown Panel 形态**  
  用户口头提出：`“帮我查下 TailAgent 现在 approve_on_mention 和 Tool 审批两条链路怎么隔离的，顺便看下业界怎么接 ACP 权限回调。”`  
  嘴模型检索本地 Playbook 索引，在 Panel 生成 `rev 1` 草案：

  ```markdown
  # Task: 审批链路梳理与 ACP 权限回调对比
  - rev: 1 | status: drafting
  - playbook: investigation (+ quick-research)
  - mode: read-only
  - target_workspace: tailagent (main)
  - goal: 厘清 TailAgent v0.3.2 两套审批链路边界，并对比 ACP 双向权限协议
  - acceptance:
    - 给出关键文件与符号调用路径
    - 输出差异化对比表与推荐演进方案
  - guardrails:
    - 严禁修改任何仓库文件或切换分支
    - 如结论需改代码，必须另起 feature/bug-fix 任务
  ```

- **脑模型决策（匹配 · 分支/Worktree · Session）**  
  确认后，脑模型校验 `mode: read-only`，直接复用绑定在 `main` 分支的主 Workspace，**不创建 Worktree**；向 `workspaces` 申请共享读锁（允许多个调研任务并发执行）。Session 策略上，若该 `main` Workspace 存在同类未过载的调研 `HandSession` 且主题相关，可 `--resume` 复用以吃满仓库代码 Prompt Cache；否则新建独立只读 Session（挂载 `--sandbox` 与只读 `plan` 模式）。

- **手模型执行路径、跨机协作与收尾**  
  手模型在 `main` 目录下读源码（`packages/core/src/rooms.ts`、`packages/dsh-plugin/src/wake.ts`），若含 `quick-research` 则执行 `moyu search`，最终将引用准确的结论回填到 Room 消息流，状态直接收敛为 `completed`（跳过 PR/Merge 阶段）。如需跨机对比 Linux 与 macOS 差异，可只读派发一个远端 `investigation` 子任务汇总。

- **暴露出的硬性架构需求**
  1. Workspace 锁必须区分**共享读锁（`read-shared`）**与**排他写租约（`write-exclusive`）**，防止“只读调研也排队创建一堆无用 Worktree”或阻塞其他调研。
  2. 只读任务需具备硬性权限护栏（`--mode plan` + `--sandbox` + 写工具拦截），不能仅靠 Prompt 叮嘱。
  3. 当调研得出“需要改代码”的结论时，系统必须支持**升格重路由**：生成新的 `feature` / `bug-fix` Task 草案并派往 Worktree，禁止直接在原只读 `main` 会话中顺手改文件。

---

### 场景 2 · 真实环境复现与缺陷修复（`bug-fix`）

**真实 Playbook 锚点**：`bug-fix` 要求科学调试——先在匹配表面亲自复现，再通过二分假设与插桩日志锁定唯一根因机制；跨函数边界需先 `architect`；在原表面完成“失败→通过”的逐字验证，且具备轻量测试路径时按 `tdd` + `sequence-verifiable-units` 将失败复现提交排在修复提交之前；最后接 `opening-a-pr`。

- **触发话术与 Task Markdown Panel 形态**  
  用户口头提出：`“刚刚 Mac 端点了 Stop，Linux 端 CoT 卡片偶尔还停在 running，帮我复现并修掉。”`  
  嘴模型起草 `rev 1`（目标锁定 `bug-fix`，默认策略标记为 `derive-worktree`，提示“确认后由脑读取源码补充复现入口与涉及模块”）。用户可在 Panel 中补上一句 `“重点查 wake.ts 和 rooms.ts 的状态广播顺序”`，或直接在聊天里让嘴刷新为 `rev 2`。

- **脑模型决策（匹配 · 分支/Worktree · Session）**  
  脑模型拉取 `moyu playbook get bug-fix --json`，在主仓库只读预检后判定任务包含“写改动 + 运行测试/插桩”。按规则在 `main` 上**先允许只读快速探针**或直接从 `origin/main` 派生隔离 Worktree（如 `.worktrees/fix-stop-stale-cot`）并申请排他写租约。Session 策略：新建专用 `HandSession` 绑定该 Worktree，避免历史闲聊上下文干扰二分假设淘汰过程。

- **手模型执行路径、跨机协作与收尾**  
  手模型在隔离 Worktree 中复现缺陷、添加最小插桩采集日志、二分排除错误假设，确认根因后实施最小修复；若需要双机真实联调，则通过 TailAgent WS 将**纯复现验证步骤**派发到远端机器（Node B）的只读/测试 Session。原表面验证通过后，按“失败复现 → 最小修复”拆成原子提交，运行 `opening-a-pr` 发起 PR，Task 状态进入 `ready_to_merge`。

- **暴露出的硬性架构需求**
  1. 支持**“只读定位 → 写修复”两段跃迁**：若初始 Task 在 `main` 做初步复现分析，一旦决定写代码/插桩，控制壳必须强制派生并切换到隔离 Worktree。
  2. Hand 必须保留完整终端执行能力与实时日志流回传（`AgentExecutionTrace` + 审批通道），支持长时间复现与测试而不被默认短超时误杀（延续 `v0.3.2` `wakeIdleTimeoutMs = 0` 的设计精神）。
  3. 同一 Bug 复现往往涉及多机真实环境（如 Mac ↔ Ubuntu），需要跨机派发轻量验证任务并回传原表面证据的能力。

---

### 场景 3 · 新功能开发与中途追改需求（`feature` / `refactoring`）

**真实 Playbook 锚点**：`feature` 强制执行「追踪子系统 → `architect` 定型 → 4 项吞吐量检查点（阻塞前置/独立并行/共享可变状态/最小安全拆解）→ 显式领域数据结构委派 → 真表面验证 → 小步有序提交 → `opening-a-pr`」；强耦合代码归属单一 owner，不建议在污染严重的旧会话里无限链式打断。`refactoring` 则要求先以行为契约测试（而非仅类型检查）钉死基线，先删后加，同波迁移调用方并删除旧 API，验证等价性与阅读负担下降。

- **触发话术与 Task Markdown Panel 形态**  
  用户先让嘴起草“给 Room 加 Workspace 绑定与弹窗选择器”的 `feature` 任务（`rev 1`）。手执行到一半时，用户在聊天里追改：`“先别改数据库外键，改成可多绑；顺便把旧的单一 cwd 逻辑抽掉。”`  
  嘴模型生成 `rev 2` Task Panel，与 `rev 1` 并列展示 diff，等待用户确认变更作用域。

- **脑模型决策（匹配 · 分支/Worktree · Session）**  
  - 首次派发：根据 `feature` / `refactoring` 派生专属 Worktree（独占写锁），记录 `Task → Workspace → HandSession` 绑定关系。
  - **中途追改决策（关键分叉）**：
    - **小幅补充 / 同一设计主干**：通过控制壳中断或排队当前轮次，等 `cancel_draining` 收敛后，在**同一 Worktree + 同一 `HandSession`（`--resume`）**注入增量 Revision diff，保留已读取的代码缓存与心智模型；
    - **目标推翻 / 范围大幅漂移**：遵循 `feature` Playbook “Spawn a fresh owner rather than chaining interrupts”，将旧 `HandSession` 封存为 `superseded`，在**干净分支/重置后的 Worktree** 启用全新 `HandSession`，并在 prompt 中仅注入精简的交接摘要与 `rev` 差异。

- **手模型执行路径、跨机协作与收尾**  
  单一 Owner 手进程负责代码耦合的主干实现，先写结构与契约测试（`refactoring` 必选），并在独立文件层面按需内部扇出 `subagent`。验收通过后，若设计存在争议可拉起 `interrogate` 多视角对抗审查，最终按可验证原子单元提交并创建 PR。

- **暴露出的硬性架构需求**
  1. `TaskRevision` 必须具备**不可变版本链与乐观锁 CAS（`expectedRev`）**，防止用户在 Panel 手工编辑与嘴模型异步改写互相覆盖。
  2. 追改指令下发前必须经历确定的**取消与排空（`cancel_draining`）**阶段，严禁两个写入轮次同时踩同一 Worktree。
  3. 脑层必须显式区分**“同 Session 增量续跑”**与**“封存旧 Session 重建新 Owner”**两条路径，避免长对话污染导致的反复返工。

---

### 场景 4 · 多任务并行交付与跨机盲审合入（`multi-phase-plan` + `autopilot-stack` / `shipping`）

**真实 Playbook 锚点**：`multi-phase-plan` 产出只读实施计划（PR 序列、依赖 DAG、文件边界、unit/live/perf 验收清单与人工门禁集合），等待显式 go 后才开干；`autopilot-stack` 按 `autopilot-full` 并行推进（每 PR 独占隔离工作区、早期建 PR、`--force-with-lease`、`schedule` 心跳看门狗、独立盲审），停在 `verified` 交人工决定合入；`shipping` 强调 **“CI 绿灯和 bot approve 不等于 verdict”**，只有**未编写该 PR 代码的独立验收员**跑通真实表面给出的 `PASS` / `PASS+NOTES` 才算有效，且 rebase 后需比对 `git patch-id` 判定旧 verdict 是否继续有效，自底向上逐个 squash merge 并 retarget 子 PR。

- **触发话术与 Task Markdown Panel 形态**  
  用户：`“按三阶段把 Workspace 池、HandRunner 和 Fleet Dashboard 拆成独立 PR 并行推，Mac 写代码、Ubuntu 做盲审验收，全部验完先别自动合。”`  
  嘴模型生成 `multi-phase-plan` 父 Task Markdown（含 PR-1/PR-2/PR-3 依赖 DAG、每项的文件触碰边界及 `merge_policy: stop_at_verified`）。用户确认后，先跑出计划，再按显式 `go` 裂变为 3 个子 Task。

- **脑模型决策（匹配 · 分支/Worktree · Session）**  
  - **并发隔离**：3 个子 Task 分别派生 3 个独立 Worktree，各持有排他写租约；独立无依赖 PR 从 `main` 并行拉出，有依赖的 PR 按 `autopilot-stack` 显式记录 `parentTaskId` 与 `baseBranch`。
  - **盲审硬隔离（不可违背红线）**：当 PR 进入 `verifying` 阶段，脑层强制检查验收 Session 必须满足 `session.authorTaskId !== targetTask.id` 且优先跨机路由到 Node B（Ubuntu），**绝不允许复用编码的 `HandSession`**，并新建 `fresh-blind` 只读验收 Session（挂载隔离 Worktree checkout PR head）。

- **手模型执行路径、跨机协作与收尾**  
  编码 Hand 在各自 Worktree 完成实现、自测、去注释与 `opening-a-pr`，推送分支并上报 head SHA。控制壳通过 TailAgent Ed25519 WS 将验收任务包派给 Node B，Node B 拉取对应 PR head 实测，回传 `PASS` / `PASS+NOTES` / `FAIL` 与对应 `verdictSha` + `patchId`。若下层 PR 更新触发栈式 rebase，脑层自动计算新旧 `git patch-id`，一致则保留 verdict，否则标记失效并重派盲审。`autopilot-stack` 停在 `ready_to_merge`，`shipping` 则自底向上逐个执行 `gh pr merge --squash` 并回读 `gh pr view` 确认 `state=MERGED` 且 `baseRefName=main`。

- **暴露出的硬性架构需求**
  1. Task 模型必须支持 **父子拆解（`parentTaskId`）与依赖栈（`dependsOnTaskId` / `baseBranch`）**，以及 `patchId`、`verdictSha`、`verifierPeerId` 等验真字段。
  2. **盲审硬隔离约束必须写在确定性控制壳里**（数据库/代码层拒绝同一 `HandSession` 或同一作者身份自审签发 `PASS`），不能只靠 Prompt。
  3. 跨机调度与心跳监控需要轻量统一的 Fleet 遥测视图，否则多机多 PR 并行时人类无法判断哪个任务卡在写代码、哪个在等审批、哪个在等盲审。

---

### 场景 5 · 跨天断点续接、定期合并与工作树安全回收（`session-pickup` + `pause-safely` + `opening-a-pr` + `worktree-cleanup`）

**真实 Playbook 锚点**：`pause-safely` 要求在原子边界停机、提交 `wip:` 并写出冷启动恢复笔记；`session-pickup` 从 `transcript.jsonl`、`decisions.tsv` 和分支末尾倒序重建状态，避免“从头再验证一遍”导致返工；`opening-a-pr` 规范化原子提交与 <40 行 6 段式 PR 正文；`worktree-cleanup` 则规定**必须先记录 `df -h /`，且路径一律来自 `git worktree list` 而非手打**——审计桶只是建议不是删权，存在 `wip:N` 未提交改动或活跃会话占用时必须暂停交人工确认，删目录保留分支 ref 并 `git worktree prune`。

- **触发话术与 Task Markdown Panel 形态**  
  - 续接：`“接着昨天 Ubuntu 那个 HandRunner 的 worktree 继续跑，别重做已经测过的部分。”`
  - 回收：`“每周整理一次 tailagent 这个 Project，把合入的 worktree 收掉，有未提交改动的列给我看。”`  
  嘴模型生成 `session-pickup` 任务单（附历史 `convId`/分支锚点）或 `worktree-cleanup` 审计任务单（默认 `delete_mode: audit_then_confirm`）。

- **脑模型决策（匹配 · 分支/Worktree · Session）**  
  - **续接**：脑层查询 `hand_sessions` 找到对应 `workspaceId` 的 `agyConvId`、分支 HEAD 与最近 `status`，若仍可用则直接 `--resume <convId>`；若旧会话已压缩/损坏，则读取会话轨迹尾段生成紧凑恢复摘要，新建 Session 并显式标明“已验证事实，跳过重复复现”。
  - **定期 GC**：由确定性定时器触发（只读扫描，**零 Token 起步**），枚举 `git worktree list --porcelain`，交叉核对 `origin/<defaultBranch>` 合并状态、PR 状态、`wip:N` 未提交修改、`scratch:N` 未跟踪文件、本地 `hand_sessions` 活跃锁及 `agy conversations list` 占用磁盘，落盘 `maintenance_audits` 报告。仅对“已合入 + 工作区干净 + 无活跃 Session”项标记 `safe_to_prune`，其余一律标记 `hold`。

- **手模型执行路径、跨机协作与收尾**  
  续接任务继续推进并经 `opening-a-pr` 收口；GC 审计结果推送至 Fleet 大盘及通知卡片，用户勾选批准后，控制壳逐条执行 `git worktree remove --force <path>` + `git worktree prune`（保留分支 ref）及可选 `agy conversations compact`，前后记录 `df -h /` 回收空间。

- **暴露出的硬性架构需求**
  1. `HandSession` 必须将外部 CLI 会话 ID（如 `agy` 的 `convId`）、关联 `workspaceId`、`taskId`、活跃租约状态及最后心跳时间持久化到 SQLite，支持重启与跨天断点续接。
  2. **GC 绝对安全红线**：严禁后台任务静默删除存在未提交跟踪改动（`wip:N`）、未合入提交或被活跃/挂起 `HandSession` 占用的 Worktree；审计路径必须由 `git worktree list` 机器枚举，禁止 LLM 自由拼接 `rm -rf` 路径。
  3. 常规周期巡检必须**先走纯确定性脚本/只读扫描**，仅当出现异常冲突或待归因报告时才唤醒脑 LLM，避免后台空转烧 Token。

---

### 五大场景 → 核心架构需求汇总矩阵

| 场景与真实 Playbook | 分支与 Worktree 策略 | Session 策略 | 跨机协作形态 | 暴露的硬性架构不变量 |
| :--- | :--- | :--- | :--- | :--- |
| **1. 只读源码调研**<br/>`investigation` / `quick-research` | 绑定 `main` 主目录，不建 Worktree；共享读锁 | 可复用同类只读 Session（保缓存）或新建只读 Session | 可选只读子任务分片 | 读写锁分离（`read-shared` vs `write-exclusive`）；只读护栏（`plan`+`sandbox`）；改代码必须升格新建写 Task |
| **2. 复现与缺陷修复**<br/>`bug-fix` | 初步只读后写修复必迁隔离 Worktree；排他写锁 | 新建干净专用 `HandSession`，避免历史闲聊污染假设 | 跨机派发真表面复现验证 | 只读定位→写修复阶段跃迁；长任务无默认短超时；流式 CoT 与审批实时透传 |
| **3. 新功能与中途追改**<br/>`feature` / `refactoring` | 独占 Worktree；重构先钉行为契约测试 | 小改 `cancel_draining` 后 `--resume`；大改封存重建 Fresh Owner | 单一 Owner 为主，按需内部扇出 | `TaskRevision` 不可变版本链 + CAS `expectedRev`；取消排空防双写；漂移判据防上下文污染 |
| **4. 多任务并行与盲审合入**<br/>`multi-phase-plan` / `autopilot-stack` / `shipping` | 多 Worktree 并行；依赖任务栈式 `baseBranch` | 编码与验收强制物理隔离；`fresh-blind` 只读验收 Session | A 机编码 → Ed25519 WS → B 机独立盲审 | 父子 DAG 依赖模型；**控制壳硬拦截同源/自审签发 PASS**；`git patch-id` 跨 rebase 验真；Fleet 可观测 |
| **5. 续接、合并与安全回收**<br/>`session-pickup` / `pause-safely` / `opening-a-pr` / `worktree-cleanup` | `git worktree list` 机器枚举，按合并态分桶 | 持久化 `agyConvId` 支持跨天 `--resume`；旧会话压缩回收 | 按设备各自执行本地 GC 与盘点汇总 | 确定性零 Token 定时审计；**绝不静默删 `wip:N` / 未合入 / 活跃占用目录**；删 Worktree 保留分支 ref |

---

## 第三章：TailAgent 下一代「嘴-脑-手」完整架构构想

本章给出唯一推荐架构，不做模棱两可的多选项折中。所有设计均锚定 TailAgent `v0.3.2` 真实代码底座（`@tailagent/core`、`dsh-tailagent`）及实测可用的 `moyu` / `agy` CLI 接口。

### 3.1 核心架构裁决

#### 裁决 A（回答 Q1）：脑 → 手采用「目标 Workspace 目录级独立 `agy` 进程」，手内部按需自用 `subagent`

**结论**：脑模型派活给手模型时，**不采用脑的嵌套 `subagent`**，而是由控制壳在目标 Workspace 目录（`cwd`）下启动或恢复独立的 `agy` 进程，挂载本机共享 `agy server`，通过 `--output-format stream-json --input-format stream-json` 与 `--resume <convId>` 驱动（二期可平滑切换至 `agy acp --stdio --process-per-session`），将其作为一等公民持久化进 `hand_sessions` 池。只有在**单个手任务内部**需要并行读多文件或拆小模块时，手才自行决定是否调用 `subagent` 扇出。

| 评估维度 | 目标目录独立 `agy` 进程（推荐） | 脑模型 `subagent` |
| :--- | :--- | :--- |
| **生命周期解耦** | 手进程独立存活，挂载 `agy server`；脑单轮结束、重启或 `dsh` 重载后，手仍可按 `convId` 找回并安全排空 | 绑定在脑的父会话生命周期内，父会话崩溃、取消或压缩会连带打断甚至丢失在跑子任务 |
| **Prompt Cache 与断点续接** | 每个 Worktree 持有稳定 `convId`，跨天可用 `agy --resume <convId>` 精确续接并命中前缀缓存，适配 `session-pickup` | 难以跨天按 Workspace 独立寻址与精准复用，也无法被 GC 引擎独立审计和 `conversations compact` 回收 |
| **`cwd` 与沙箱硬隔离** | 进程级物理隔离 `cwd`、环境变量、`--mode`（`plan`/`accept-edits`/`auto`）、`--sandbox` 与 `--add-dir` | 共享脑的父进程环境与默认权限边界，多 Worktree 并发写时极易误踩路径 |
| **流式 CoT 与审批可观测性** | 独立 NDJSON `stream-json` 流直接一一映射为 TailAgent `AgentExecutionTrace`，挂接到现有 `ChainOfThoughtCard` 精确急停与审批 | 子代理轨迹折叠进父回合内部，前端难以区分多个并行 Task 的进度、耗时、审批与独立 Stop |
| **脑模型上下文零污染** | 脑只看结构化摘要、`patchId`、状态与失败归因，上下文始终轻量可控，可长期值守调度 | 大量工具输出、构建日志和调试轨迹回灌脑上下文，迅速挤压注意力并烧高 Token |

#### 裁决 B（回答 Q2）：采用「一级导航双视图（Rooms | Fleet）+ Settings 子页 + Room 内右侧 Task Panel 抽屉」

**结论**：不把重型机器大盘塞进聊天室主界面破坏对话聚焦，也不退回纯聊天室导致多机状态盲视。采用 **3 个一级入口 + 1 个轻量状态胶囊 + Room 内可切换右抽屉**：
- **`Rooms`（主聊天视图）**：专注人-嘴对话与 Task 协作，右侧抽屉在 `Task Panel`（Markdown 草案/版本 diff/确认派发/当前关联 Task 状态）与 `Members` 之间切换；
- **`Fleet`（机器与任务大盘）**：按设备（Mac / Ubuntu / 其他 Tailnet 节点）聚合展示 Brain 心跳、`Project → Workspace → HandSession` 树、并行 Task 队列、待盲审 PR 与待确认 Worktree GC 报告；
- **`Settings`（独立设置子页）**：收口当前塞满 `SidebarPane.tsx` 的配对码、LAN 隐身与邀请、Tailnet 设备匹配/墓碑、节点资料编辑、模型配置（嘴 `mouthModel` / 脑与手 `agy` 模型）与默认超时阈值；
- **顶栏轻量 `Pulse` 状态胶囊**：常驻显示在线机器数、在跑 Hand 数、待审批/待确认 GC 红点，点击一键直达 `Fleet` 或对应审批卡片。

#### 纠偏 C：嘴模型实行「两段式起草」，防止 Flash 幻觉污染代码细节

DeepSeek Flash 强在低延迟意图对齐、结构化整理和成本控制，但在未深度阅读目标仓库前直接编写文件级、函数级实现 Prompt，极易捏造不存在的路径、符号或过时 API。因此规定：
1. **第一段（嘴 · Intent Spec）**：DS Flash 只负责将用户口语意图与 `moyu playbook list` 的摘要匹配，产出紧凑的 Task Markdown Spec（目标、推荐 Playbook、目标 Workspace、验收断言、约束红线、待澄清问题），呈现在 Panel 供用户确认；
2. **第二段（脑 · Execution Brief）**：用户点击确认后，脑（`agy gemini-4-neon-high`）在真实仓库目录做轻量只读预检，并拉取 `moyu playbook get <name> --json` 全文，将骨架细化为带真实文件锚点、验证命令与分支策略的 `Execution Brief` 派给手执行。

#### 纠偏 D：Playbook 零复制桥接（`moyu cli` 为单一真相源）

绝不把 26 个 Playbook 拷贝进 TailAgent 仓库维护两套文案。新增薄层 `PlaybookRegistry` 直接调用本地 `moyu playbook list --json` 与 `moyu playbook get <name> --json`（该接口已原生返回 `markdown` 与 `mermaid` 字段），启动时缓存轻量索引与内容指纹。跨机协同仅通过 TailAgent 控制帧交换 Playbook 名称与索引摘要，执行端各自读取本机 `moyu cli`，零双写漂移。

---

### 3.2 整体系统架构图与端到端 Task Pipeline 流程图

#### 总体架构图（嘴-脑-手 + 资产池 + 多机拓扑）

```mermaid
flowchart TB
  subgraph SG_UI["dsh App 前端界面 · React + dsw Tokens"]
    UI_ROOM["Rooms 聊天室<br/>Chat + Task Panel / Members"]
    UI_FLEET["Fleet 机器与任务大盘<br/>Task / Brain / Worktree"]
    UI_SET["Settings 设置子页<br/>配对 · 邀请 · 节点 · 模型"]
  end

  subgraph SG_MOUTH["嘴层 · Mouth Layer (dsh 快模型)"]
    MOUTH["DeepSeek Flash<br/>意图对齐 · Playbook 骨架"]
    PANEL["TaskSpecPanel<br/>rev 版本链 · CAS 乐观锁"]
    MOUTH --> PANEL
  end

  subgraph SG_NODE["本机 TailAgent 节点 · @tailagent/core (Node A)"]
    subgraph SG_BRAIN["脑层 · 控制壳 + 推理核"]
      SHELL["确定性控制壳<br/>读写锁 · Worktree · 门禁"]
      BRAIN_LLM["agy gemini-4-neon-high<br/>预检 · Session 决策 · 归因"]
      PB["PlaybookRegistry<br/>moyu playbook --json"]
    end
    subgraph SG_POOL["SQLite 资产池与治理 · WAL"]
      POOL_DB["projects / workspaces<br/>tasks / hand_sessions / audits"]
      GC["Project GC & Merge<br/>worktree-cleanup · shipping"]
    end
    SHELL <--> BRAIN_LLM
    SHELL --> PB
    SHELL <--> POOL_DB
    GC <--> POOL_DB
  end

  subgraph SG_HAND["手层 · HandRunner (共享 agy server)"]
    H_MAIN["main 只读 Hand<br/>cwd=repo · 共享并发"]
    H_WT["worktree 写 Hand<br/>cwd=.wt/task · 独占写锁"]
    H_REV["盲审 Hand<br/>fresh convId · 只读验收"]
  end

  PEER["远端节点 · Node B<br/>Ed25519 WS · Tailnet/LAN"]

  UI_ROOM --> MOUTH
  PANEL -->|"确认派发"| SHELL
  UI_SET --> SHELL
  SHELL -->|"--print stream-json"| H_MAIN
  SHELL -->|"租约 + --resume"| H_WT
  SHELL -->|"盲审隔离"| H_REV
  SG_HAND -.->|"NDJSON trace / 审批 / 裁决"| SHELL
  SHELL -.->|"SSE CoT 卡片"| UI_ROOM
  POOL_DB -.->|"fleet-telemetry"| UI_FLEET
  GC -.->|"待确认 GC 清单"| UI_FLEET
  SHELL <-.->|"task-dispatch / 盲审"| PEER
```

#### 端到端 Task Markdown Panel → Brain → Hand → GC 执行流水线

```mermaid
flowchart TB
  U["1. 用户口头需求<br/>或运行中追改"] --> DRAFT["2. 嘴 · DS Flash ⇄ Task Panel<br/>查 moyu playbook list · rev N<br/>支持手工直改 CAS 与口头迭代"]
  DRAFT -->|"确认派发"| G{"3. 确定性门禁<br/>非 Guest 且<br/>expectedRev 匹配"}
  G -.->|"冲突 / 越权拒绝"| DRAFT
  G -->|"放行落盘"| B["4. 脑 · Neon High 预检<br/>拉取 playbook get --json<br/>补全真实锚点 Execution Brief"]

  B -->|"只读 (investigation)"| W_RO["5a. main Workspace<br/>共享读锁 · plan + sandbox"]
  B -->|"写入 (bug-fix / feature)"| W_RW["5b. 隔离 Worktree<br/>排他写租约 · 单写唯一索引"]

  W_RO -->|"复用 + 未超水位"| S_RES["6a. 复用 HandSession<br/>--resume external_conv_id"]
  W_RO -->|"新建只读会话"| S_NEW["6b. 新建 HandSession<br/>全新 convId · 零污染隔离"]
  W_RW -->|"同任务微调 (排空后)"| S_RES
  W_RW -->|"盲审 / 漂移 / 新任务"| S_NEW

  S_RES --> H["7. 目录级 HandRunner 执行<br/>cwd=目标目录 · 共享 agy server<br/>stream-json 实时输出"]
  S_NEW --> H
  H -.->|"200ms 节流 trace"| COT["8. Chat 内联 CoT 卡片<br/>Stop 急停 · Allow / Deny"]
  COT -.->|"审批决策 / 追改"| H

  H -->|"只读任务"| DONE["9a. 归档 completed<br/>结论回填 Room"]
  H -->|"写任务 PR"| REV["9b. 跨机 / 异源独立盲审<br/>patch-id 验真 · squash merge"]
  H -.->|"定时只读扫描"| GC["9c. Project GC 安全审计<br/>git worktree list + 活跃会话<br/>无 wip 确认后 remove/prune"]
  REV -.->|"合入后纳入回收候选"| GC
```

---

### 3.3 六大核心子系统详细设计（锚定 TailAgent `v0.3.2` 代码底座）

#### 子系统 1：数据模型与持久化（SQLite 演进）

在 `packages/core/src/storage.ts`（现有 `TailAgentStorage`，基于 `node:sqlite` `DatabaseSync`、WAL、`PRAGMA foreign_keys = ON`、`busy_timeout = 5000` 及 `BEGIN IMMEDIATE` 事务）内新增 7 张核心表，保持既有 13 张表零破坏兼容。

在 `packages/core/src/types.ts` 扩展 Branded IDs（沿用现有 `__brand` 约束）：
- `ProjectId`（`prj_`）、`WorkspaceId`（`ws_`）、`TaskId`（`tsk_`）、`HandSessionId`（`hs_`）、`AuditId`（`aud_`）。

```sql
CREATE TABLE IF NOT EXISTS projects (
  project_id TEXT PRIMARY KEY,
  peer_id TEXT NOT NULL,                  -- 归属设备（本机或镜像远端）
  name TEXT NOT NULL,
  root_path TEXT NOT NULL,                -- Git 仓库主目录绝对路径
  default_branch TEXT NOT NULL DEFAULT 'main',
  remote_url TEXT,
  gc_interval_ms INTEGER NOT NULL DEFAULT 604800000, -- 默认 7 天只读审计
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(peer_id, root_path)
);

CREATE TABLE IF NOT EXISTS workspaces (
  workspace_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  peer_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('main', 'worktree')),
  path TEXT NOT NULL,                     -- 来自 git worktree list 的真实路径
  branch TEXT,
  base_branch TEXT,
  task_id TEXT,                           -- worktree 归属主 Task（main 为 NULL）
  is_dirty INTEGER NOT NULL DEFAULT 0,
  dirty_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('active', 'idle', 'stale', 'pending_gc', 'removed')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(peer_id, path),
  FOREIGN KEY (project_id) REFERENCES projects(project_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS room_workspace_bindings (
  room_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  bound_by_peer_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (room_id, workspace_id),
  FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  parent_task_id TEXT,                    -- multi-phase-plan 子任务父指针
  depends_on_task_id TEXT,                -- autopilot-stack 依赖前序任务
  owner_peer_id TEXT NOT NULL,            -- 负责执行与持锁的设备
  playbook_name TEXT NOT NULL,            -- 对应 moyu playbook name
  mode TEXT NOT NULL CHECK (mode IN ('read_only', 'write', 'verify_only', 'maintenance')),
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'drafting','ready','queued','dispatching','running',
    'awaiting_approval','verifying','ready_to_merge',
    'merged','completed','stopped','failed','archived'
  )),
  current_rev INTEGER NOT NULL DEFAULT 1,
  confirmed_rev INTEGER,
  workspace_id TEXT,
  write_lock_held INTEGER NOT NULL DEFAULT 0 CHECK (write_lock_held IN (0, 1)),
  active_hand_session_id TEXT,
  author_hand_session_id TEXT,            -- 用于盲审硬拦截：verifier != author
  pr_number INTEGER,
  head_sha TEXT,
  verdict_sha TEXT,
  patch_id TEXT,
  verdict TEXT CHECK (verdict IN ('PASS','PASS+NOTES','FAIL')),
  verifier_peer_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(workspace_id) ON DELETE SET NULL
);

-- 关键不变量：同一写 Workspace 任意时刻最多只能被一个 Task 持有排他写锁；只读 Task (write_lock_held=0) 可并发
CREATE UNIQUE INDEX IF NOT EXISTS idx_workspaces_single_active_writer
  ON tasks(workspace_id)
  WHERE write_lock_held = 1 AND workspace_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS task_revisions (
  task_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  author_kind TEXT NOT NULL CHECK (author_kind IN ('mouth', 'human', 'brain')),
  spec_markdown TEXT NOT NULL,            -- 人类可读/可直改的 Task Markdown
  brief_markdown TEXT,                    -- 脑层确认后生成的 Execution Brief
  playbook_name TEXT NOT NULL,
  change_note TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, rev),
  FOREIGN KEY (task_id) REFERENCES tasks(task_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS hand_sessions (
  hand_session_id TEXT PRIMARY KEY,
  peer_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  task_id TEXT,
  runner_kind TEXT NOT NULL,              -- 'agy' | 'dsh' | 'codex' | 'claude'
  external_conv_id TEXT,                  -- 如 agy --resume 使用的 convId
  role TEXT NOT NULL CHECK (role IN ('reader', 'writer', 'verifier', 'maintenance')),
  model TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('idle','running','awaiting_approval','draining','superseded','closed')),
  turn_count INTEGER NOT NULL DEFAULT 0,
  last_summary TEXT,
  last_heartbeat_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS maintenance_audits (
  audit_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  peer_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('worktree_gc', 'merge_stack')),
  df_before TEXT,
  df_after TEXT,
  items_json TEXT NOT NULL,               -- 各 worktree/PR 的判定桶与依据（safe_to_prune / hold / wip:N）
  status TEXT NOT NULL CHECK (status IN ('pending_confirm', 'approved', 'executed', 'dismissed')),
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  FOREIGN KEY (project_id) REFERENCES projects(project_id) ON DELETE CASCADE
);
```

**协议与安全边界扩展（`packages/core/src/protocol.ts`）**：
- 将 `LOCAL_WS_FEATURES` 从 `['agent-status', 'room-notice', 'agent-trace', 'agent-control']` 扩展追加 `'task-panel'`、`'task-dispatch'`、`'fleet-telemetry'`，保持与旧版 `v0.3.2` 节点向后协商。
- 严格保留 `room-guest` 沙箱边界：**Guest 成员默认禁止调用 `task.confirm` / `task.dispatch` / `maintenance.approve`**，避免访客触动宿主本地文件系统与 Git Worktree。

---

#### 子系统 2：嘴层（Mouth Layer · `dsh` Flash）

锚定 `packages/dsh-plugin/src/index.ts`（`TailAgentService`、`Config`）、`packages/dsh-plugin/src/wake.ts`（`DshAgentWakeBridge`）、`packages/dsh-plugin/src/tools.ts` 与 `packages/core/src/router.ts`（`RoomRouter`）。

1. **轻量模型与工具收权**  
   在 `Config` 中新增 `mouthModel`（默认映射 `dsh` 快速非思考模型，如 `deepseek-chat`）与 `mouthPreset`（轻量对话预设），与原 `agentPreset: 'standard'` 解耦。嘴会话保留 `RoomRouter` 现有的三道省钱护栏（H2H = 0 Token、仅 `@mention` 增量唤醒 `agent_cursors.last_read_seq`、A2A `hop / maxHops` 熔断 + 人类插话 `interruptRoom`），但**移除嘴会话中的高危 shell/写文件工具**，防止 Flash 在聊天流里越权直接改代码。

2. **专属工具集（扩展 `tools.ts`）**  
   保留现有 10 个 `tailagent_*` 工具（及 `WAKE_SESSION_PREFIX` 禁发自消息防护），新增 5 个轻量只读/草案工具：
   - `tailagent_playbook_search`：调用 `PlaybookRegistry` 查询 `moyu playbook list --query` 摘要；
   - `tailagent_workspace_list`：读取当前 Room 绑定的 `workspaces` 与 `hand_sessions` 摘要；
   - `tailagent_task_draft`：创建 `status='drafting'` 任务及 `rev 1` Markdown；
   - `tailagent_task_revise`：携带 `expectedRev` 为现有任务生成新 `rev` 草案；
   - `tailagent_task_dispatch`：仅允许携带已由人类确认的 `confirmed_rev` 提交给脑层队列（未确认时硬性报错 `TASK_NOT_CONFIRMED`）。

3. **`TaskSpecPanel` 版本与 CAS 并发协议**  
   嘴异步生成新版本与用户在 Panel 内手工直改可能并发发生，因此所有 `task.revise` 与 `task.save` RPC 均必须携带 `expectedRev`。控制壳在 `BEGIN IMMEDIATE` 事务中校验 `tasks.current_rev === expectedRev`；若不匹配则返回 `409 REV_CONFLICT` 并带回最新版本供前端显示 diff 合并，绝不静默覆盖用户手改内容。

---

#### 子系统 3：脑层（Brain Layer · 确定性外壳 + `agy` Neon High 推理核）

脑层绝不能是一坨自由发挥的 Prompt，必须拆成**确定性控制壳（Deterministic Control Shell）**与**推理核（Brain Reasoning Core）**两层：

- **确定性控制壳（纯 TypeScript，运行在 `@tailagent/core` / `dsh-plugin` Host 进程）**：
  - 负责 `BEGIN IMMEDIATE` 事务写锁申请/释放、Task 状态机合法跃迁、`git worktree add/list/remove/prune` 执行、`expectedRev` CAS 校验、`cancel_draining` 排空等待；
  - 负责**盲审硬拦截**（`mode === 'verify_only'` 时校验 `verifier_peer_id` / `hand_session_id !== task.author_hand_session_id`）、**Guest 越权拦截**、`git patch-id` 计算与比较；
  - 负责周期性 GC 定时扫描与无空闲超时看门狗，**常规监控零 Token**。

- **推理核（调用 `agy --server --print --model gemini-4-neon-high --json-schema <schema>`）**：
  - 仅在需要语义判断的节点按需单轮触发（利用 `--json-schema` 强约束输出合法 JSON 裁决）：
    1. **预检与细化 Brief**：读主仓库关键入口与 `moyu playbook get <name> --json`，把嘴的 Intent Spec 补全为可执行 Brief；
    2. **Session 复用亲和度判定**：当候选空闲 `HandSession` 多于 1 个时，评估任务相关性与是否已出现目标漂移；
    3. **失败归因与追改路由**：判断用户在运行中追改需求属于“微调延续”还是“重开 Fresh Owner”。

- **Session 复用决策树（确定性前置 + 推理核兜底）**
  ```text
  输入：confirmedTask, targetWorkspace, candidateHandSessions[]
  1. 若 task.mode == 'verify_only'（盲审验收）：
       → 硬规则：强制新建 fresh-blind 只读 HandSession（禁止复用任何 author/关联写 Session）
  2. 若 task.mode == 'read_only'（如 investigation / quick-research）：
       → 锁策略：read-shared（绑定 main）
       → 若存在同 workspace、status=='idle'、role=='reader'、turn_count < 12 且语义相关度高：
            复用 --resume <external_conv_id>（命中代码库 Prompt Cache）
       → 否则：新建 reader HandSession（--mode plan --sandbox）
  3. 若 task.mode == 'write'（bug-fix / feature / refactoring）：
       → 锁策略：write-exclusive（若当前绑定为 main，必须先派生隔离 worktree 并申请写租约）
       → 若是既有 task 的小幅追改（rev 变更未触及目标重构），且原 writer Session 仍可用、turn_count < 20：
            先执行 cancel_draining → 复用原 writer HandSession（--resume）注入 rev diff
       → 若是范围大幅漂移、或旧 Session 状态异常/上下文过载、或新 task：
            旧 Session 标 superseded（保留历史轨迹）→ 在干净 Worktree 新建 writer HandSession
  ```

---

#### 子系统 4：手层（Hand Layer · 目录级 `HandRunner` 与 `AgyDirectoryRunner`）

锚定 `v0.3.2` 已经打磨成熟的观测与控制原语：`AgentExecutionTrace`、`AgentTraceStep`、`sanitizeAgentExecutionTrace`（`TRACE_MAX_STEPS = 32`）、`AgentControlHandler`、`RoomEngine.publishLocalAgentStatus`、`TRACE_EMIT_THROTTLE_MS = 200` 以及前端 `ChainOfThoughtCard.tsx`。

1. **统一可插拔接口 `HandRunner`**
   ```ts
   export interface HandLaunchSpec {
     readonly handSessionId: HandSessionId;
     readonly taskId: TaskId;
     readonly workspacePath: string;            // 真实 cwd（main 或 worktree）
     readonly externalConvId?: string;          // 传入则 --resume
     readonly model: string;                    // 默认 'gemini-4-neon-high'
     readonly mode: 'plan' | 'accept-edits' | 'auto';
     readonly sandbox: boolean;
     readonly prompt: string;
     readonly signal: AbortSignal;
   }

   export interface HandRunner {
     readonly kind: 'agy' | 'dsh' | 'codex' | 'claude';
     runTurn(
       spec: HandLaunchSpec,
       onTrace: (trace: AgentExecutionTrace, phase?: string) => void,
       onApproval: (req: AgentToolApprovalPayload) => Promise<AgentToolApprovalDecision>,
     ): Promise<{
       readonly status: 'completed' | 'stopped' | 'error';
       readonly externalConvId?: string;
       readonly replyText: string;
       readonly finalTrace: AgentExecutionTrace;
     }>;
     sendFollowup?(handSessionId: HandSessionId, text: string): Promise<void>;
     stop(handSessionId: HandSessionId): Promise<void>;
   }
   ```

2. **首版实现：`AgyDirectoryRunner`**
   - 节点启动时检测并拉起共享本地 `agy server status` / `agy server start`，确保跨轮次会话常驻；
   - 每次执行回合以目标 `workspacePath` 为 `cwd`，通过 `spawn` 启动（或向常驻进程写入 NDJSON）：
     ```sh
     agy --server --print \
       --model gemini-4-neon-high \
       --output-format stream-json \
       --input-format stream-json \
       --mode <plan|accept-edits|auto> \
       [--sandbox] \
       [--resume <externalConvId>] \
       --print-timeout 0s
     ```
     注：`--input-format stream-json` 从 stdin 按行读取 NDJSON 并要求配合 `--output-format stream-json`；`--print-timeout 0s` 对齐 TailAgent `v0.3.2` 取消默认硬超时的策略。
   - **流式映射零重写复用 CoT 卡片**：解析 stdout 的 NDJSON 事件流（thinking / tool call / tool result / final result / `convId`），沿用 `TRACE_EMIT_THROTTLE_MS = 200` 节流转换成 `AgentExecutionTrace`，调用既有的 `node.publishAgentStatus` 推往前端 SSE 与远端 WS——现有 `ChainOfThoughtCard.tsx` 的折叠时间线、实时计时与 `Stop` 急停按钮**无需推倒重写**。
   - **权限审批演进路径**：首版 `print + stream-json` 通道遇到高危命令时先结合 `--mode` 与 `--sandbox` 控制风险，并在需要人工放行时通过挂起/确认重派闭环；二期无缝切换至 `agy acp --stdio --process-per-session --sandbox --add-dir <dir>`，获得标准 ACP JSON-RPC 双向交互式工具审批回调，直接接通 `ChainOfThoughtCard` 已有的 `Allow / Deny` 按钮。

3. **多 CLI 扩展**：后续新增 `CodexHandRunner`、`ClaudeHandRunner` 或复用现有 `dsh` in-process `AgentHandle` 封装 `DshHandRunner`，仅需实现 `HandRunner` 接口并向注册表登记，嘴与脑协议完全不变。

---

#### 子系统 5：定期回收与合并治理引擎（Project GC & Merge Loop）

直接对齐 `worktree-cleanup`、`autopilot-stack`、`shipping` 三个真实 Playbook 的安全不变量：

1. **Worktree GC 定期审计（零副作用扫描 → 人类勾选 → 安全清理）**
   - 每个 `Project` 按 `gc_interval_ms`（默认 7 天）或用户在 `Fleet` 手动点击触发只读审计；
   - 第一步记录 `df -h /`，严格通过 `git worktree list --porcelain` 枚举所有真实工作树路径（**严禁手填或让 LLM 拼接路径**）；
   - 第二步逐条计算 6 项事实：`isMerged`（相对 `origin/<defaultBranch>`）、PR 状态（`gh pr view`）、未提交跟踪改动数 `wip:N`、未跟踪临时文件数 `scratch:N`、本地 `hand_sessions` 是否存在 `running/awaiting_approval` 租约、磁盘占用及对应 `agy conversations list` 条目；
   - 第三步分类落盘 `maintenance_audits`（`status='pending_confirm'`）：
     - `safe_to_prune`：已合入 + 无 `wip` + 无活跃 `HandSession`；
     - `hold_wip`：存在 `wip:N` 未提交改动 → 前端附 diff 摘要，**绝不自动删**；
     - `hold_active`：关联活跃/挂起 `HandSession` 或近期对话仍在引用 → 列出对应 `taskId` / `convId`；
     - `hold_unmerged`：分支未合入主干。
   - 用户批准后，控制壳仅对确认清单执行 `git worktree remove --force <path>` + `git worktree prune`（保留 Git 分支 ref 以便兜底恢复），并按需调用 `agy conversations compact` 压缩闲置会话，记录执行后 `df -h /` 回收量。

2. **多 Task 有序合并流水线（Merge Stack）**
   - 按 `parent_task_id` 与 `depends_on_task_id` 构建依赖 DAG；
   - 仅当某个 Task 满足 `verdict IN ('PASS', 'PASS+NOTES')` 且 `verifier_peer_id` / 验收 Session 与作者隔离，才纳入连续可合入队列（contiguous verified run）；
   - 沿用 `shipping` 的 `git patch-id` 规则：前序 PR 合入后自动 retarget 子 PR 至 `main` 并 rebase，比较新旧 `patch-id`——若完全一致（或仅噪音差异）则保留 verdict，否则标回 `verifying` 重派独立盲审；
   - 发生代码冲突或连续触发 3 次 rebase 重试时，立即熔断并推送至 `Fleet` 待人工介入。

---

#### 子系统 6：UI 信息架构重构方案

锚定现有 `packages/dsh-plugin/src/client/`（复用 `--dsw-*` 主题 tokens、`dsh` 原生 UI 原语及 `TailAgentClientStore` 单一 SSE/RPC 通道）。

**重构后整体信息架构线框图**：

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ [TailAgent]   [Rooms]  [Fleet]  [Settings]       Pulse: 2机 · 3 Hand · !1  │
└────────────────────────────────────────────────────────────────────────────┘

[Rooms 视图]（默认聊天协作面）
┌───────────────────┬─────────────────────────────────┬──────────────────────┐
│ Rooms 列表 (220px)│ # tailagent-dev  [main ▾] [+WT] │ [Task Panel|Members] │
│ + 新建 Room       │─────────────────────────────────│ rev 2 · drafting     │
│ # tailagent-dev   │  人类: 修一下 Stop 后 CoT 残留  │ playbook: bug-fix    │
│   └ feat/cot  ●1  │  @mouth (DS Flash): 已更新 rev2 │ ──────────────────── │
│ # research-hub    │  ┌─ 执行卡片 (ChainOfThought) ┐ │ (可直接编辑 Markdown │
│                   │  │ @hand-wt 正在二分定位...   │ │  查看 rev diff       │
│                   │  │ [Stop]  [Allow] [Deny]     │ │  [保存] [确认派发])  │
│                   │  └────────────────────────────┘ │                      │
│ (低频配对/节点状态│─────────────────────────────────│                      │
│  已迁入 Settings) │ [输入框: 输入需求或 @mention  ] │                      │
└───────────────────┴─────────────────────────────────┴──────────────────────┘

[Fleet 视图]（机器、资产池与治理大盘）
┌──────────────────────────────┬─────────────────────────────────────────────┐
│ 设备节点 (mac-mini / ubuntu) │ 项目资产树 · tailagent                      │
│ ● mac-mini  Brain: online    │ ├─ main          [只读 1]   ● active        │
│   2 running · 1 pending GC   │ ├─ .wt/fix-cot   [写锁 tsk_a] ● running     │
│ ● ubuntu    Brain: online    │ └─ .wt/old-ui    [merged]   ⚠待确认回收     │
│   1 verifying (blind)        │ ─────────────────────────────────────────── │
│                              │ 并行 Task / PR 栈与盲审状态表               │
│ [立即扫描 Worktree GC]       │ 待确认审计：勾选清理 / 查看 wip diff        │
└──────────────────────────────┴─────────────────────────────────────────────┘

[Settings 视图]（低频配置与安全收口）
  • 节点资料与 @handle（原 EditProfileModal）
  • 设备配对与 LAN 隐身/邀请（原 SidebarPane 下半区 + PairingModal + JoinLanRoomModal）
  • 墓碑记录 / Dismatch 管理
  • 模型与执行器：嘴 mouthModel、脑/手默认 CLI 与模型、agy server 状态、GC 周期
```

**现有 `v0.3.2` 客户端组件迁移清单**：

| 现有文件 / 模块 | 迁移策略 | 具体改动 |
| :--- | :--- | :--- |
| `client/index.tsx` | 复用 | 保留 `sidebar.panellist`、`sidebar.panellist.trailing`（汇总未读与待确认数）与 `main` 槽位注册 |
| `TailAgentApp.tsx` | 拆分升级 | 增加顶部紧凑导航栏（`Rooms \| Fleet \| Settings` + `Pulse` 胶囊）与视图路由状态；移除常驻混排 |
| `SidebarPane.tsx` | 瘦身 + 搬迁 | `Rooms` 仅留房间树与绑定 Workspace 标记；配对码、已发现/已配对、墓碑、Tailnet/LAN 状态徽章迁入 `Settings` 子页 |
| `ChatPane.tsx` | 复用 + 轻量增强 | 顶栏新增当前 Room 绑定 Workspace 切换胶囊；保留 `@mention` 护栏、Markdown 渲染与消息分组 |
| `ChainOfThoughtCard.tsx` | 直接复用 | 零结构重写，直接消费 `AgyDirectoryRunner` 映射出的 `AgentExecutionTrace` |
| `MemberDrawer.tsx` | 包装复用 | 并入右侧可切换抽屉的 `Members` Tab，默认新增 `Task Panel` Tab |
| `Modals.tsx` | 拆分下沉 | `CreateRoomModal` 增加可选本地 Workspace 绑定步骤；`PairingModal`/`EditProfileModal`/`JoinLanRoomModal` 主逻辑迁入 `Settings` 子页 |
| `store.ts` & `shared/api.ts` | 增量扩展 | 在现有 `/api/tailagent.rpc` 与 SSE `/api/tailagent.events` 上新增 `task.*`、`workspace.*`、`fleet.*`、`maintenance.*` RPC actions 与事件类型（注意保持单请求体 ≤ 128 KiB 或为长 Markdown 放宽专用路由上限至 512 KiB） |

---

### 3.4 关键权衡分析（Trade-offs）与路线图衔接

#### 关键设计权衡

| 设计决策 | 核心收益 | 代价与风险 | 缓解措施 |
| :--- | :--- | :--- | :--- |
| **目录独立 `agy` 进程 vs 脑的 `subagent`** | 物理 `cwd`/沙箱隔离、跨天 `--resume` 命中缓存、独立 CoT 与急停、脑上下文零污染 | 多进程内存与 `agy server` 连接管理复杂度更高 | 复用单个共享 `agy server` 进程，按活跃任务数设定单机最大并发 Hand 上限 |
| **两段式起草（嘴 Intent → 脑 Brief）** | 保留 DS Flash 低延迟与低成本，杜绝 Flash 盲猜代码路径导致幻觉 | 用户确认后多出一次脑模型轻量预检回合（数秒级） | 只读简单查询直接跳过重度预检，前端在 `dispatching` 态实时显示预检进度 |
| **确定性控制壳 + LLM 推理核** | 锁、CAS、盲审红线、GC 安全门禁 100% 可单测可证伪，零 Token 空转 | 控制壳状态机与 SQLite DDL 开发量高于纯 Prompt 编排 | 沿用现有 `node:sqlite` + Branded IDs 范式，把状态机收敛到纯 TS 单元测试 |
| **Playbook 零复制桥接（直读 `moyu cli`）** | 26 个 Playbook 单一真相源，升级 `moyu cli` 即刻生效，无双份漂移 | 运行节点需预装 `moyu cli`；跨机版本可能不一致 | 启动时检测 `moyu` 可用性与索引摘要，跨机协议传递摘要并在缺失时降级提示安装 |
| **一级双视图 `Rooms \| Fleet` + `Settings`** | 聊天聚焦不被运维噪音干扰，多机多任务状态在 `Fleet` 一屏尽览 | 用户在聊天与大盘间需多一次点击切换 | 顶栏常驻 `Pulse` 胶囊与可点击红点通知；Room 右抽屉保留本房间关联 Task 实时态 |
| **确认制 GC vs 全自动静默删除** | 彻底消除误删 `wip` 未提交改动与活跃会话的风险 | 需要人工定期点一次勾选批准 | 仅列出需确认项并预勾选 `safe_to_prune`，支持在 `Fleet` 一键清理干净且已合入的工作树 |

#### 三阶段与里程碑映射

具体工作包拆解、文件级落点、串并行编排、验证门禁及风险探针统一收口至[第四章](#第四章分阶段落地实施计划与工程编排)，本章不再重复展开：

| 原阶段 | 对应里程碑与版本 | 交付主线 |
| :--- | :--- | :--- |
| **Phase 1** | **M1（`v0.4.0`）** | UI 三主视图收口（`Rooms` / `Fleet` 骨架 / `Settings`）+ SQLite 7 张资产表全量一次迁移与单写部分唯一索引 + `PlaybookRegistry` + Room 绑定 `main`/派生 `worktree` + 嘴层与右侧可编辑 `TaskSpecPanel` |
| **Phase 2** | **M2（`v0.5.0`）** | Gate 0 双端 `agy` `stream-json` 探针 → 确定性控制壳 + 脑推理核（`gemini-4-neon-high`）+ 目录级 `AgyDirectoryRunner` 接入 `v0.3.2` 内联 `ChainOfThoughtCard` 与审批/急停通道 |
| **Phase 3** | **M3（`v0.6.0`）** | 跨机 `task.dispatch` / 异源 `fresh-blind` 盲审（`shipping`）+ `fleet.telemetry` 完整 `Fleet` 大盘 + 定时只读 Project GC（`worktree-cleanup`）+ 多 Task 堆叠合并（`opening-a-pr` / `autopilot-stack`）+ 可选 ACP/Dsh Runner |

---

## 第四章：分阶段落地实施计划与工程编排

本章将第三章推荐架构拆解为三个可独立发布、向后兼容 `v0.3.2` 的里程碑，给出精确到现有/新增文件路径的工作包、串并行依赖、退出门禁及开工首个垂直切片。

### 4.1 交付原则与里程碑总览（`v0.4.0` → `v0.5.0` → `v0.6.0`）

#### 四条硬性交付原则

1. **三段独立可发版，杜绝数周大重构**：每个里程碑收口时都必须产出通过卫生检查的 Ubuntu/macOS 通用 `.tgz` 安装包，并在 `mac-mini`、`moyu`（Ubuntu）与 `MacBook Pro` 完成真实联调冒烟后发布，随时可回滚、可停留。
2. **多端滚动升级零中断**：保持 `protocolVersion: 1` 不变（`packages/core/src/protocol.ts` 中 `parsePublicNodeInfo` 与 `parseStealthHelloInfo` 对版本号做严格 `=== 1` 校验），新增控制帧全部经 `LOCAL_WS_FEATURES` 能力协商与 `isUnknownForwardCompatFrame` 向前兼容，确保升级窗口内 `v0.3.2` 节点的基础配对、聊天、审批与 CoT 完全可用。
3. **先锁共享契约，再并行扇出**：SQLite 7 张资产表 Schema、`Branded IDs` 与 RPC/WS 类型必须在每个里程碑首包内冻结，随后按无文件重叠边界派发并行 Worker，避免多 Worker 同时修改 `storage.ts`、`protocol.ts` 或 `shared/api.ts`。
4. **实测协议先于解析器编码**：在编写任何 `agy` NDJSON 解析器前，必须先跑通 M2 Gate 0（`WP-2.0`），在 macOS 与 Ubuntu 上实测真实输出、退出码与审批行为并固化为测试 Fixture。

#### 里程碑总览

| 里程碑 | 版本 | 核心目标 | 交付物摘要 | 依赖基线 |
| :--- | :--- | :--- | :--- | :--- |
| **M1** | **`v0.4.0`** | **骨架与交互闭环** | UI 三主视图收口（`Rooms` / `Fleet` 骨架 / `Settings` + `Pulse` 胶囊）；SQLite 7 张资产表全量一次迁移与 `idx_workspaces_single_active_writer` 部分唯一索引；`PlaybookRegistry`（零复制直调 `moyu playbook --json`）；Room 绑定 `main`/派生 `worktree`；嘴层（`dsh` 快速非思考模型）与右侧可编辑 `TaskSpecPanel`（`rev N` 版本链 + `expectedRev` CAS 乐观锁 + 一键确认入池 `ready`） | `v0.3.2`（`94780c1`） |
| **M2** | **`v0.5.0`** | **脑-手引擎与实机执行闭环** | Gate 0 双端实测 `agy --server --print --output-format stream-json --input-format stream-json --resume` 与审批协议固化契约测试；确定性控制壳（读写锁/租约、`git worktree`、`cancel_draining`、盲审禁复用与非 Guest 门禁）；脑层 `agy` `gemini-4-neon-high` 预检与 Session 复用决策；目录级 `AgyDirectoryRunner` 接入 `v0.3.2` 内联 `ChainOfThoughtCard`（200ms 节流、Stop 急停与审批通道）；跑通 `investigation`、`bug-fix`、`feature` 三大场景端到端闭环 | M1（`v0.4.0`） |
| **M3** | **`v0.6.0`** | **多机协同、Fleet 大盘与自治运维** | 跨机 `task.dispatch` / 异源 `fresh-blind` 盲审验收（`shipping`）；`fleet.telemetry` 完整 `Fleet` 机器与任务实时大盘；定时只读 Project GC 安全巡检（`worktree-cleanup` 硬门禁 `merged && clean && !activeSession` + 待确认清理卡片）；多 Task 堆叠有序合并（`opening-a-pr` / `autopilot-stack` / `git patch-id` 验真）；可选独立扩展 `AgyAcpRunner` 与 `DshHandRunner` | M2（`v0.5.0`） |

#### 里程碑依赖与并行工作流图

```mermaid
flowchart TB
  subgraph M1["M1 · v0.4.0 骨架与交互闭环"]
    direction TB
    WP11["WP-1.1 锁契约与建表<br/>7表迁移 · 单写索引"]
    WP12["WP-1.2 Playbook 与工作区<br/>零复制桥接 · 绑定校验"]
    WP13["WP-1.3 嘴层模型解耦<br/>agentOptions · 5工具"]
    WP14["WP-1.4 RPC 与 SSE 扩展<br/>512KiB · 409 CAS"]
    WP15["WP-1.5 三主视图收口<br/>Rooms / Fleet / Settings"]
    WP16["WP-1.6 TaskSpecPanel<br/>rev diff · 确认入池"]
    REL1(["v0.4.0 发布门禁<br/>macOS + Ubuntu .tgz"])
    WP11 --> WP12
    WP11 --> WP13
    WP11 --> WP14
    WP12 --> WP13
    WP14 --> WP15
    WP14 --> WP16
    WP15 --> WP16
    WP13 --> REL1
    WP16 --> REL1
  end

  subgraph M2["M2 · v0.5.0 脑-手引擎与实机执行"]
    direction TB
    WP20["WP-2.0 Gate 0 实测探针<br/>双端 stream-json 契约"]
    WP21["WP-2.1 确定性控制壳<br/>读写锁 · worktree · 门禁"]
    WP22["WP-2.2 脑推理核<br/>Neon High · Brief 预检"]
    WP23["WP-2.3 目录 HandRunner<br/>AgyDirectoryRunner"]
    WP24["WP-2.4 流式 CoT 桥接<br/>200ms · Stop 审批"]
    WP25["WP-2.5 三大核心场景闭环<br/>调研 / 修 Bug / 追改"]
    REL2(["v0.5.0 发布门禁<br/>双端实机 agy 验收"])
    WP20 --> WP22
    WP20 --> WP23
    WP21 --> WP22
    WP21 --> WP23
    WP21 --> WP24
    WP23 --> WP24
    WP22 --> WP25
    WP23 --> WP25
    WP24 --> WP25
    WP25 --> REL2
  end

  subgraph M3["M3 · v0.6.0 多机协同与自治运维"]
    direction TB
    WP31["WP-3.1 跨机派发与盲审<br/>task.dispatch · 异源验收"]
    WP32["WP-3.2 Fleet 实时大盘<br/>telemetry · Pulse 红点"]
    WP33["WP-3.3 定时 Project GC<br/>只读巡检 · 确认清理"]
    WP34["WP-3.4 多任务堆叠合并<br/>DAG · patch-id 验真"]
    WP35["WP-3.5 可选扩展 Runner<br/>agy acp · DshHand"]
    REL3(["v0.6.0 发布门禁<br/>跨机盲审 + GC 验收"])
    WP31 --> WP32
    WP31 --> WP34
    WP32 --> REL3
    WP33 --> REL3
    WP34 --> REL3
    WP33 -.->|"复用 GC 卡片"| WP32
    WP35 -.->|"不阻塞主干"| REL3
  end

  REL1 --> WP20
  REL1 --> WP21
  REL2 --> WP31
  REL2 --> WP33
```

---

### 4.2 各里程碑精确工作包（Work Packages · 文件级落点 · 串并行编排）

下表路径均相对仓库根目录 `/Volumes/NVMe2T/project/tailagent`；`改` 表示修改既有文件，`增` 表示新增文件。

#### M1（`v0.4.0`）— 6 个工作包（`WP-1.1` ~ `WP-1.6`）

> **并行波次**：Wave A 串行锁定 `WP-1.1` → Wave B 三路并行（`WP-1.2`、`WP-1.3` 接口就绪后推进、`WP-1.4`）→ Wave C 并行收口（`WP-1.5` 与 `WP-1.6` 协同完成抽屉壳与 Task 面板）。

| WP | 目标 | 精确代码落点（`改` / `增`） | 依赖与串并行 | 核心不变量与边界约束 |
| :--- | :--- | :--- | :--- | :--- |
| **WP-1.1** | 核心 Branded IDs、SQLite 7 张资产表全量一次迁移、`idx_workspaces_single_active_writer` 单写部分唯一索引与 WS 特征位预留 | `改` `packages/core/src/types.ts`、`packages/core/src/storage.ts`、`packages/core/src/protocol.ts`（`LOCAL_WS_FEATURES` 追加 `'task-panel'`，保持 `protocolVersion: 1`）、`packages/core/src/index.ts`；<br/>`增` `packages/core/src/workspace-store.ts`（组合委托保持 `node:sqlite` + `BEGIN IMMEDIATE`） | **串行首包**（锁定 Schema 与类型，阻塞后续全部 WP） | 既有 13 张表零破坏；零原生 C++ 扩展（保障 Ubuntu 兼容）；同写 Workspace 任意时刻最多一个 `write_lock_held = 1` 任务 |
| **WP-1.2** | `PlaybookRegistry`（零复制调用 `moyu playbook list/get --json` + 内存缓存与内容指纹）与本地 `WorkspaceManager`（`git rev-parse` / `git worktree list --porcelain` 校验、Room 绑定 `main`/派生 `worktree`） | `改` `packages/core/src/node.ts`、`packages/core/src/rooms.ts`、`packages/core/src/index.ts`；<br/>`增` `packages/core/src/playbooks.ts`、`packages/core/src/workspaces.ts` | 依赖 `WP-1.1`；可与 `WP-1.3`、`WP-1.4` **并行** | `moyu` 缺失或报错时优雅降级并上报诊断信息；严禁跨机传递绝对路径；`room-guest` 调用绑定/写/确认操作一律返回 `403 GUEST_FORBIDDEN` |
| **WP-1.3** | 嘴层解耦（显式快模型与工具收权）与 5 个草案工具 | `改` `packages/dsh-plugin/src/index.ts`（`Config` 新增 `mouthProvider` / `mouthModel` / `mouthPreset`）、`packages/dsh-plugin/src/wake.ts`（`ctx.agents.create/resume` 传 `agentOptions` + `handle.model.select()` 覆盖会话级投影，不污染全局 `agentDefaultModel`；嘴会话不挂载 `standard` 编程预设，用 `tools.guard` / `restrict({ deny })` 禁写工具）、`packages/dsh-plugin/src/tools.ts`；<br/>`增` `packages/dsh-plugin/src/mouth-tools.ts`（`tailagent_playbook_search`、`tailagent_workspace_list`、`tailagent_task_draft`、`tailagent_task_revise`、`tailagent_task_dispatch`） | 依赖 `WP-1.1`、`WP-1.2` 接口；可与 `WP-1.4`、`WP-1.5` **并行** | 未经人类确认（无 `confirmed_rev`）调用 `tailagent_task_dispatch` 硬报 `TASK_NOT_CONFIRMED`；保留 `WAKE_SESSION_PREFIX` 禁发自消息与三道路由省钱护栏 |
| **WP-1.4** | Host RPC & SSE 契约扩展（`workspace.*`、`playbook.*`、`task.*`） | `改` `packages/dsh-plugin/src/shared/api.ts`、`packages/dsh-plugin/src/api-routes.ts`（`task.save` / `task.revise` 请求体上限放宽至 `512 KiB`，其余保持 `128 KiB`；`expectedRev` 不匹配返回 `409 REV_CONFLICT`）、`packages/dsh-plugin/src/client/store.ts`、`packages/dsh-plugin/src/client/transport.ts` | 依赖 `WP-1.1`；可与 `WP-1.2`、`WP-1.3` **并行** | 兼容既有 `/api/tailagent.rpc` 与 SSE `/api/tailagent.events` 通道；错误体统一走 `TailAgentError` envelope |
| **WP-1.5** | UI 三主视图收口（`Rooms` / `Fleet` 骨架 / `Settings`）与顶栏 `Pulse` 状态胶囊 | `改` `packages/dsh-plugin/src/client/components/TailAgentApp.tsx`、`SidebarPane.tsx`、`ChatPane.tsx`、`Modals.tsx`、`client/styles.css`、`client/locales.ts`、`locale/en.json`、`locale/zh.json`；<br/>`增` `packages/dsh-plugin/src/client/components/TopNavBar.tsx`、`SettingsView.tsx`、`FleetView.tsx` | 依赖 `WP-1.4`；与 `WP-1.6` **协同并行** | 复用 `--dsw-*` tokens 与 `dsh` 原语；`v0.3.2` 配对码、LAN 隐身/邀请、Tailnet 匹配、墓碑与审批入口零退化 |
| **WP-1.6** | 右侧可编辑 `TaskSpecPanel`（`rev N` 版本链 + diff + `409` 冲突合并条 + 一键确认入池 `ready`） | `改` `packages/dsh-plugin/src/client/components/MemberDrawer.tsx`、`TailAgentApp.tsx`、`client/styles.css`；<br/>`增` `packages/dsh-plugin/src/client/components/RightDrawer.tsx`、`TaskSpecPanel.tsx` | 依赖 `WP-1.4`、`WP-1.5` 抽屉壳 | 用户直改与嘴异步改写并发时零静默覆盖（`409` 展示双方版本差异）；Guest 视角禁用且服务端双重拦截 |

#### M2（`v0.5.0`）— 6 个工作包（`WP-2.0 Gate 0` + `WP-2.1` ~ `WP-2.5`）

> **并行波次**：Wave A 双路并行（`WP-2.0` Gate 0 实测探针与 `WP-2.1` 确定性控制壳）→ Wave B 并行（`WP-2.2`、`WP-2.3`）→ Wave C（`WP-2.4` 流式 CoT 桥接）→ Wave D（`WP-2.5` 三大核心场景串通）。

| WP | 目标 | 精确代码落点（`改` / `增`） | 依赖与串并行 | 核心不变量与边界约束 |
| :--- | :--- | :--- | :--- | :--- |
| **WP-2.0**<br/>*(Gate 0)* | 双端（macOS + `moyu` Ubuntu）实测 `agy server start/status` 与 `agy --server --print --model gemini-4-neon-high --output-format stream-json --input-format stream-json --mode <plan\|accept-edits> --sandbox --resume <convId> --print-timeout 0s` 真实 NDJSON 事件、退出码、`SIGTERM` 排空与审批行为，固化契约测试 | `增` `tests/core/fixtures/agy-stream-json.ndjson`、`tests/core/v0.5.0-agy-contract.test.mjs`、`packages/dsh-plugin/src/hand/agy-protocol.ts` | **串行第一阻塞门禁**（阻塞 `WP-2.2`、`WP-2.3` 解析器编写）；可与 `WP-2.1` **并行** | 绝不凭猜测写解析器；Fixture 必须来自本机与 Ubuntu 实测原始脱敏日志 |
| **WP-2.1** | 确定性控制壳（零 Token）：读写锁租约、`git worktree add/list/remove/prune`（纯 `execFile('git', ...)`）、Task 状态机合法跃迁、盲审禁复用硬拦截、非 Guest 门禁与 `cancel_draining` 排空 | `改` `packages/core/src/node.ts`、`packages/core/src/storage.ts`、`packages/core/src/index.ts`；<br/>`增` `packages/core/src/brain-shell.ts`、`packages/core/src/git-worktree.ts` | 依赖 `WP-1.1`、`WP-1.2`；可与 `WP-2.0` **并行** | 禁止 shell 字符串拼接 `git` 参数；`verify_only` 强制校验 `verifier != author`；`room-guest` 绝不进入写路径；状态跃迁 100% 纯 TS 可单测 |
| **WP-2.2** | 脑推理核：按需单轮 `agy --server --print --model gemini-4-neon-high --json-schema` 预检、拉取 `moyu playbook get --json` 生成 `brief_markdown`、多候选 Session 复用与目标漂移判定 | `改` `packages/dsh-plugin/src/index.ts`；<br/>`增` `packages/dsh-plugin/src/brain/reasoning-core.ts`、`packages/dsh-plugin/src/brain/schemas.ts` | 依赖 `WP-2.0`、`WP-2.1`；可与 `WP-2.3` **并行** | `--json-schema` 校验失败或超时时执行确定性降级策略（保留原 `spec_markdown` 与默认新建隔离 Session），不卡死队列 |
| **WP-2.3** | 可插拔 `HandRunner` 与目录级 `AgyDirectoryRunner`：共享 `agy server` 探活冷启动、单机并发上限排队、`external_conv_id` 与心跳持久化、启动孤儿会话对账与过期写锁回收 | `增` `packages/dsh-plugin/src/hand/runner.ts`、`packages/dsh-plugin/src/hand/agy-directory-runner.ts`、`packages/dsh-plugin/src/hand/server-manager.ts` | 依赖 `WP-2.0`、`WP-2.1`；可与 `WP-2.2` **并行** | 物理隔离 `cwd`、`--mode` 与 `--sandbox`；`--print-timeout 0s` 不误杀长任务；重启后能凭 `external_conv_id` 对账并回收僵尸锁 |
| **WP-2.4** | 流式 CoT 桥接（200ms 节流映射 `AgentExecutionTrace`、`TRACE_MAX_STEPS = 32`）+ Stop 急停与审批通道接入 `ChainOfThoughtCard.tsx` | `改` `packages/dsh-plugin/src/wake.ts`、`packages/dsh-plugin/src/index.ts`、`packages/dsh-plugin/src/api-routes.ts`、`packages/dsh-plugin/src/shared/api.ts`、`packages/dsh-plugin/src/client/components/ChainOfThoughtCard.tsx`；<br/>`增` `packages/dsh-plugin/src/hand/trace-adapter.ts` | 依赖 `WP-2.1`、`WP-2.3` | 嘴与手状态发布按来源隔离，不互相覆盖；`v0.3.2` 审批与急停回归全绿 |
| **WP-2.5** | `investigation`、`bug-fix`、`feature` 三大核心场景端到端串通 + 运行中追改（`cancel_draining` → `--resume` 或封存 `superseded` 开 Fresh Owner）+ `investigation` 一键升格为写任务草案 | `改` `packages/dsh-plugin/src/client/components/TaskSpecPanel.tsx`、`ChatPane.tsx`、`packages/dsh-plugin/src/client/store.ts`、`packages/dsh-plugin/src/api-routes.ts` | 依赖 `WP-2.2`、`WP-2.3`、`WP-2.4` | 只读升格写任务严禁沿用原 `main` 会话直接写文件；追改必须先排空旧轮次再注入 `rev` 差异 |

#### M3（`v0.6.0`）— 5 个工作包（`WP-3.1` ~ `WP-3.5`）

> **并行波次**：`WP-3.1` 串行锁定跨机帧与盲审语义，`WP-3.3` 可直接从 M2 基线并行起跑；`WP-3.1` 完成后 `WP-3.2` 与 `WP-3.4` 并行推进；`WP-3.5` 全程可选独立并行，不阻塞 `v0.6.0` 主干发布。

| WP | 目标 | 精确代码落点（`改` / `增`） | 依赖与串并行 | 核心不变量与边界约束 |
| :--- | :--- | :--- | :--- | :--- |
| **WP-3.1** | 跨机 `task.dispatch` / `task.event` / `task.verdict` / `fleet.telemetry` WS 帧、`LOCAL_WS_FEATURES`（`'task-dispatch'`、`'fleet-telemetry'`）与异源 `fresh-blind` 盲审验收（`shipping`） | `改` `packages/core/src/protocol.ts`、`packages/core/src/transport.ts`、`packages/core/src/node.ts`、`packages/core/src/brain-shell.ts`；<br/>`增` `packages/core/src/cross-node-dispatch.ts` | **串行协议首包**（阻塞 `WP-3.2`、`WP-3.4`）；可与 `WP-3.3`、`WP-3.5` **并行** | 保持 `protocolVersion: 1`；`room-guest` 连接拒收全部 `task.*` / `fleet.*` 帧；跨机载荷零绝对路径；作者 `HandSession` 或同源身份自审硬拒 |
| **WP-3.2** | `fleet.telemetry` 实时聚合、完整 `FleetView` 大盘与 `TopNavBar` `Pulse` 红点计数 | `改` `packages/dsh-plugin/src/client/components/FleetView.tsx`、`TopNavBar.tsx`、`client/store.ts`、`api-routes.ts`、`shared/api.ts`、`client/styles.css`；<br/>`增` `packages/core/src/fleet-telemetry.ts` | 依赖 `WP-3.1`；可与 `WP-3.3`、`WP-3.4` **并行** | 对缺少 `'fleet-telemetry'` 能力的旧版节点优雅显示离线/旧版本徽章，不报错崩溃 |
| **WP-3.3** | 定时只读 Project GC 安全巡检（`worktree-cleanup`）：记录 `df -h /` + `git worktree list --porcelain` 机器枚举 + 6 项事实核对 + `maintenance_audits` 待确认卡片 + 确认后 `git worktree remove --force` 与 `prune`（保留分支 ref）及可选 `agy conversations compact` | `改` `packages/core/src/node.ts`、`packages/dsh-plugin/src/api-routes.ts`、`packages/dsh-plugin/src/shared/api.ts`；<br/>`增` `packages/core/src/maintenance-gc.ts`、`packages/dsh-plugin/src/client/components/GcAuditCard.tsx` | 依赖 `WP-2.1`；可与 `WP-3.1`、`WP-3.2` **并行** | 定时巡检零 Token 起步；`safe_to_prune` 硬门禁 `merged && clean (wip===0) && !activeSession`；绝不静默删目录，禁止 LLM 自由拼接路径 |
| **WP-3.4** | 多 Task 堆叠有序合并（`opening-a-pr` / `autopilot-stack` / `shipping`）：`parent_task_id` / `depends_on_task_id` DAG、contiguous verified run、`gh pr merge --squash` + `gh pr view` 回读校验、rebase 后 `git patch-id` 验真与 3 次重试熔断 | `改` `packages/core/src/brain-shell.ts`、`packages/dsh-plugin/src/api-routes.ts`、`packages/dsh-plugin/src/client/components/FleetView.tsx`；<br/>`增` `packages/core/src/merge-stack.ts` | 依赖 `WP-2.1`、`WP-3.1`；可与 `WP-3.2`、`WP-3.3` **并行** | 无有效盲审 `PASS`/`PASS+NOTES` 禁止合入；`patch-id` 变化自动回退 `verifying` 重派盲审；连续 3 次 conflict 熔断交人工 |
| **WP-3.5**<br/>*(可选)* | `AgyAcpRunner`（`agy acp --stdio --process-per-session --sandbox --add-dir` 双向原生权限回调）与 `DshHandRunner` 多 Runner 契约验证 | `增` `packages/dsh-plugin/src/hand/agy-acp-runner.ts`、`packages/dsh-plugin/src/hand/dsh-runner.ts` | **独立并行，不阻塞主干发布** | 实现同一 `HandRunner` 接口，无需改动嘴层与脑层控制壳协议 |

---

### 4.3 分阶段验证矩阵与退出门禁（Definition of Done）

每一层验证均需在对应里程碑发布前给出逐字命令输出或截图证据；任一门禁未过不得打 tag 发布。

| 验证层级 | M1（`v0.4.0`）退出门禁 | M2（`v0.5.0`）退出门禁 | M3（`v0.6.0`）退出门禁 |
| :--- | :--- | :--- | :--- |
| **1. Core 单测与集成测试**<br/>`pnpm run typecheck && pnpm run test` | 新增 `tests/core/v0.4.0-workspace-and-tasks.test.mjs`：验证旧库 13→20 表幂等迁移、部分唯一索引阻断同 Workspace 双写且放行多只读、CAS `expectedRev` 并发返回 `409 REV_CONFLICT`、`moyu` 缺失优雅降级、`room-guest` 调用写/绑/确认返回 `403` | 新增 `tests/core/v0.5.0-agy-contract.test.mjs` 与 `v0.5.0-brain-shell.test.mjs`：真实 Fixture NDJSON 解析与异常断流处理、只读→写强制派生 Worktree、`cancel_draining` 后 `--resume` 与漂移 `superseded` 路径、孤儿会话与过期锁回收、`verify_only` 拒复用作者会话、`v0.3.2` 全部旧测试绿灯 | 新增 `tests/core/v0.6.0-cross-node-and-gc.test.mjs`：Guest 连接拒收 `task.*`/`fleet.*`、跨机载荷零绝对路径断言、异源盲审 PASS 放行与自审硬拦截、`wip:1` 与活跃 Session 落入 `hold` 拒绝删除、干净已合入 Worktree 确认后删目录且保留分支 ref、`patch-id` 变更失效重审与 3 次冲突熔断 |
| **2. 真实双 Profile `dsh` E2E + 实机 `agy` 冒烟**<br/>`pnpm run test:e2e` | 扩展 `tests/e2e/dsh-two-profile.test.mjs` 与 `mock-llm-plugin.mjs`：建房绑定本地 Git 仓、嘴模型通过草案工具产出 `rev 1`、`TaskSpecPanel` 直改升 `rev 2` 后并发改写触发 `409`、未确认 dispatch 报错、旧版配对/审批/CoT 无回归 | E2E 验证流式 trace 200ms 节流、Stop 急停与审批透传；另增环境变量门控真实 CLI 冒烟（`TAILAGENT_REAL_AGY_E2E=1`）：在临时 Git 仓实跑 `investigation` 并发双只读与 `bug-fix` Worktree 写隔离，验证跨进程重启 `--resume <convId>` | 双 Profile 模拟 A 机派发、B 机盲审回报 `verdictSha` + `patchId`、`Fleet` 接收 `fleet.telemetry`、混杂 `v0.3.2` 模拟节点不崩不掉线；`TAILAGENT_REAL_AGY_E2E=1` 下验证双机端到端只读验收与真实 GC 审计报告 |
| **3. Headless Chrome CDP UI 验证**<br/>Dark / Light / 窄屏 | 零 console error、零 page error、零失败网络请求；截图核对：`Rooms`（窄左栏无运维堆积）、`Settings`（原配对/隐身/邀请/墓碑全保留）、`Fleet` 骨架、`TaskSpecPanel` 编辑态与 `409` 冲突条、`Pulse` 胶囊 | 新增截图核对：`AgyDirectoryRunner` 驱动的 `ChainOfThoughtCard`（运行态、审批态、Stop 已中止态）、只读任务升格提示条、追改 `rev` diff 视图，Dark/Light 与窄抽屉无溢出遮挡 | 新增截图核对：完整 `Fleet` 机器与资产树视图、并行 PR 栈状态表、`GcAuditCard`（`safe_to_prune` 预勾 vs `hold_wip` 警告态）与 `Pulse` 红点联动 |
| **4. Ubuntu `.tgz` 卫生与双机实测冒烟**<br/>`pnpm run pack:plugin` + 实机 | `scripts/pack-plugin.mjs` 全绿（零 `.node`/`.dylib`/`.so`/`.dll`/`.exe`、零 `workspace:`、零 `/Users/`/`/Volumes/`/`/opt/homebrew/` 路径、隔离 hoisted 安装通过）。<br/>**`mac-mini` ↔ `moyu` 冒烟**：两端升级 `v0.4.0`，与仍在 `v0.3.2` 的节点互聊正常；在 `mac-mini` 为 `tailagent` 建房绑定 `main`，口头提需求生成 `rev 1`，手改并点确认入池 `ready` | `.tgz` 卫生检查全绿。<br/>**`mac-mini` ↔ `moyu` 冒烟**：在 `mac-mini` 并发派发 2 个 `investigation` 只读任务观察零 Worktree 创建与双 CoT 实时刷新；再派 1 个 `bug-fix` 任务观察自动派生 Worktree、中途追改触发 `cancel_draining` 后 `--resume` 继续、手动 Stop 立即收敛且无残余运行态 | `.tgz` 卫生检查全绿。<br/>**`mac-mini` ↔ `moyu` 冒烟**：`mac-mini` 完成改动推 PR → 自动派 `moyu` Ubuntu 拉起 `fresh-blind` 只读 Session 回传 `PASS` + `patchId`；触发 `tailagent` Project GC，确认测试用 `wip:1` Worktree 被标为 `hold` 不被删，干净已合入 Worktree 确认后移除且分支 ref 仍可 `git rev-parse` |

---

### 4.4 关键工程风险、前置技术探针与首个垂直切片（Vertical Slice）

#### Top 4 前置工程风险与缓解措施

1. **`agy` CLI `stream-json` 与权限审批协议不确定性（M2 Gate 0）**  
   - **实测现状**：本机实测 `agy server status` 默认返回 `Status: inactive`（`--server` 参数说明“fail if none is running”），而 `agy models` 已确认 `gemini-4-neon-high` 可用，`agy acp` 存在 `--process-per-session` 与 `--sandbox`。但 `stream-json` NDJSON 确切字段名、多轮 stdin 写入、`--resume` 复用及 `print` 模式下交互审批事件的真实行为尚未在 macOS 与 Ubuntu 双端落盘验证。  
   - **前置缓解**：`WP-2.0` 先行在 `mac-mini` 与 `moyu`（Ubuntu）跑一次性最小探针，记录冷启动 `agy server start` 行为、真实 NDJSON 样本、退出码与 `SIGTERM` 排空耗时，固化为 `tests/core/fixtures/agy-stream-json.ndjson` 后再编码 `agy-protocol.ts` 与 `AgyDirectoryRunner`。

2. **`dsh` 嘴模型显式绑定与工具收权踩坑**  
   - **实测现状**：核查 `@deepseek-ai/dsh-agent/src/model-selection.ts` 与 `packages/dsh-plugin/src/wake.ts`，`ctx.agents.create/resume` 支持传入 `agentOptions`，且 `AgentHandle.model.select()` 写入会话级 `model/selection` 投影，**不会污染全局 `agentDefaultModel`**；核查 `@deepseek-ai/dsh-tools` 文档确认 `ctx.tools.restrict({ allow })` 在指定名称非继承工具或 `run_code` 时会直接抛错，而 `deny` 可安全接收尚不存在的名称。  
   - **前置缓解**：嘴会话不挂载重型 `standard` 编程预设（改为独立轻量 `mouthPreset`），再叠加 `ctx.tools.guard` / `restrict({ deny })` 封禁高危写/Shell 工具，确保 Flash 嘴模型既不抢占用户全局思考模型配置，也不会在聊天流内越权改仓库。

3. **多端异构版本滚动升级兼容性（`mac-mini` / `moyu` / `MacBook Pro`）**  
   - **实测现状**：核查 `packages/core/src/protocol.ts`，`parsePublicNodeInfo` 与 `parseStealthHelloInfo` 均严格断言 `raw.protocolVersion === 1`；`packages/core/src/transport.ts` 已提供 `peerSupportsFeature(peerId, feature)` 与 `isUnknownForwardCompatFrame` 忽略未知帧。  
   - **前置缓解**：M1~M3 全程保持 `protocolVersion: 1`，严禁直接升版本号；所有新帧（`'task-panel'`、`'task-dispatch'`、`'fleet-telemetry'`）发送前必须检查 `peerSupportsFeature`，保证升级窗口内新老节点互通聊天、配对与 CoT 不掉线。

4. **单机外置盘（`/Volumes/NVMe2T`）与 Ubuntu 路径异构及卸载风险**  
   - **风险**：`mac-mini` 仓库常驻外置卷 `/Volumes/NVMe2T/project/...`，Ubuntu 位于本地盘路径，且外置卷可能出现未挂载/休眠延迟；同时 `scripts/pack-plugin.mjs` 会拦截打包产物中的 `/Volumes/` 等 macOS 绝对路径。  
   - **前置缓解**：`projects.root_path` 与 `workspaces.path` 严格归属各自 `peer_id` 本地 SQLite，跨机消息与协议载荷只传逻辑标识（`projectSlug`、`remoteUrl`、`workspaceId`、`branch`、`headSha`）；每次本地派发前强制做目录存在性、`mount` 挂载点与 `git rev-parse --show-toplevel` 预检，未挂载时立即标 `unavailable` 并告警，绝不误建空目录。

#### 首个垂直切片（M1 开工第一步）

当 owner 下达 `Go on M1 (v0.4.0)` 时，按以下最小顺序立即启动，快速拿到首个可交互真表面证据：

1. **Day 1 串行锁接口**：完成 `WP-1.1`（Branded IDs、7 张表 + 单写部分唯一索引迁移、`workspace-store.ts`、`LOCAL_WS_FEATURES` 追加 `'task-panel'`）与 `WP-1.4` 的 `shared/api.ts` RPC/SSE 类型定稿，跑通 `pnpm run typecheck && pnpm run test`。
2. **三路并行扇出（无文件重叠）**：
   - Worker A：`WP-1.2`（`PlaybookRegistry` + `WorkspaceManager`）；
   - Worker B：`WP-1.3`（`mouthModel` 会话级覆盖 + `mouth-tools.ts` 5 个草案工具）；
   - Worker C：`WP-1.5` + `WP-1.6`（`TopNavBar` / `SettingsView` / `FleetView` 骨架 / `RightDrawer` + `TaskSpecPanel`）。
3. **首个端到端垂直切片验收**：在 `/Volumes/NVMe2T/project/tailagent`（`main`）完成 `建房绑定 main → 对话触发 mouth 调用 moyu playbook list → 右侧 TaskSpecPanel 生成 rev 1 → 手改升 rev 2 + 并发改写拦截 409 → 点击确认入池 ready` 闭环，再收口 UI 细节、跑完整测试与 `.tgz` 打包发布 `v0.4.0`。
