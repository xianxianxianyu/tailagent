import type { PlaybookClassification, PlaybookDetail, PlaybookSummary } from './api.ts';
import {
  derivePlanChecklistFromGraph,
  type ParsedMermaidGraph,
  type ParsedMermaidNode,
} from './playbook-mermaid.ts';

export type SlashMode = 'playbook' | 'skill';

export type PlaybookStageId =
  | 'understand'
  | 'design'
  | 'debug'
  | 'build'
  | 'verify'
  | 'autopilot';

export type SkillSlotId =
  | 'ask-explain'
  | 'trace-verify'
  | 'clean-refine'
  | 'build-test'
  | 'system-entry'
  | 'playbook-linked';

export interface PlaybookStageDef {
  readonly id: PlaybookStageId;
  readonly titleZh: string;
  readonly titleEn: string;
  readonly slugs: readonly string[];
}

export interface SkillSlotDef {
  readonly id: SkillSlotId;
  readonly titleZh: string;
  readonly titleEn: string;
  readonly quiet: boolean;
  readonly skillIds: readonly string[];
}

export interface SlashPlaybookEntry {
  readonly slug: string;
  readonly stageId: PlaybookStageId;
  readonly titleZh: string;
  readonly titleEn: string;
  readonly shortDescZh: string;
  readonly shortDescEn: string;
  readonly classification: PlaybookClassification;
  readonly keywords: readonly string[];
  readonly mermaid: string;
  readonly nodeSkillMounts: Readonly<Record<string, readonly string[]>>;
  readonly builtinSkills: readonly string[];
  readonly command: string;
  readonly isCustom?: boolean;
}

export interface SlashSkillEntry {
  readonly id: string;
  readonly slash: string;
  readonly slotId: SkillSlotId;
  readonly titleZh: string;
  readonly titleEn: string;
  readonly shortDescZh: string;
  readonly shortDescEn: string;
  readonly whenToUseZh: string;
  readonly whenToUseEn: string;
  readonly keywords: readonly string[];
  readonly playbookLink?: string;
}

export interface CloseCallItem {
  readonly ref: string;
  readonly targetKind: 'skill' | 'playbook' | 'builtin';
  readonly targetId: string;
  readonly diffZh: string;
  readonly diffEn: string;
}

export interface CloseCallGroup {
  readonly id: string;
  readonly title: string;
  readonly items: readonly CloseCallItem[];
}

export interface SlashTriggerState {
  readonly start: number;
  readonly end: number;
  readonly preSlashText: string;
  readonly postSlashQuery: string;
}

export interface SlashMatchHit {
  readonly kind: SlashMode;
  readonly id: string;
  readonly displayLabel: string;
  readonly titleZh: string;
  readonly titleEn: string;
  readonly score: number;
}

export interface SlashMatchResult {
  readonly hasQuery: boolean;
  readonly queryText: string;
  readonly topMatches: readonly SlashMatchHit[];
  readonly matchedPlaybookIds: ReadonlySet<string>;
  readonly matchedSkillIds: ReadonlySet<string>;
  readonly preferredMode: SlashMode | null;
}

export interface SlashPlaybookGroup {
  readonly id: PlaybookStageId | 'custom';
  readonly titleZh: string;
  readonly titleEn: string;
  readonly playbooks: readonly SlashPlaybookEntry[];
}

export interface SlashSkillGroup {
  readonly id: SkillSlotId;
  readonly titleZh: string;
  readonly titleEn: string;
  readonly quiet: boolean;
  readonly skills: readonly SlashSkillEntry[];
}

export const PLAYBOOK_STAGE_DEFINITIONS: readonly PlaybookStageDef[] = [
  {
    id: "understand",
    titleZh: "01 理解",
    titleEn: "01 Understand",
    slugs: ["investigation", "quick-research", "question-graph", "topic-research", "html-brief", "session-pickup"],
  },
  {
    id: "design",
    titleZh: "02 设计",
    titleEn: "02 Design",
    slugs: ["prototype", "multi-phase-plan"],
  },
  {
    id: "debug",
    titleZh: "03 调试",
    titleEn: "03 Debug",
    slugs: ["bug-fix", "perf-issue", "hillclimb", "runtime-forensics", "trace-forensics"],
  },
  {
    id: "build",
    titleZh: "04 构建",
    titleEn: "04 Build",
    slugs: ["feature", "refactoring", "visual-parity"],
  },
  {
    id: "verify",
    titleZh: "05 交付",
    titleEn: "05 Ship",
    slugs: ["opening-a-pr", "babysit", "shipping"],
  },
  {
    id: "autopilot",
    titleZh: "06 自治",
    titleEn: "06 Autopilot",
    slugs: ["autonomous-run", "autopilot-stack", "autopilot-full", "pause-safely", "worktree-cleanup", "authoring-a-skill", "eval"],
  },
];

export const SKILL_SLOT_DEFINITIONS: readonly SkillSlotDef[] = [
  {
    id: "ask-explain",
    titleZh: "问与讲",
    titleEn: "Ask & Explain",
    quiet: false,
    skillIds: ["how", "why", "teach", "bro", "in-your-own-words", "sharpen", "reframe", "recall"],
  },
  {
    id: "trace-verify",
    titleZh: "追与查",
    titleEn: "Trace & Verify",
    quiet: false,
    skillIds: ["ketchup", "ketchup-video", "interrogate", "blast-radius", "benchmark-checklist", "statechart", "show-me-your-work"],
  },
  {
    id: "clean-refine",
    titleZh: "修与净",
    titleEn: "Clean & Refine",
    quiet: false,
    skillIds: ["no-comments", "no-prose", "unslop", "technical-writing", "correct", "reflect", "automate-me"],
  },
  {
    id: "build-test",
    titleZh: "建与测",
    titleEn: "Build & Test",
    quiet: false,
    skillIds: ["architect", "arena", "tdd", "figure-it-out", "create-verification-skill", "maintain-verification-skill", "create-formal-verification-skill", "maintain-formal-verification-skill", "typescript-best-practices"],
  },
  {
    id: "system-entry",
    titleZh: "系统入口",
    titleEn: "System Entry",
    quiet: true,
    skillIds: ["poteto-mode", "poteto-help", "setup-pstack"],
  },
  {
    id: "playbook-linked",
    titleZh: "Playbook 联动",
    titleEn: "Playbook Linked",
    quiet: true,
    skillIds: ["quick-research", "topic-research", "topic-research-plan"],
  },
];

export const SLASH_PLAYBOOKS: readonly SlashPlaybookEntry[] = [
  {
    slug: "investigation",
    stageId: "understand",
    titleZh: "只读调研",
    titleEn: "Investigation",
    shortDescZh: "深入源码厘清机制或评估方案权衡，不修改文件",
    shortDescEn: "Trace source read-only to clarify mechanisms or tradeoffs without editing files.",
    classification: { mutationMode: "read-only", workspacePolicy: "reuse-main", sessionPolicy: "reuse-preferred" },
    keywords: ["调研源码", "只读", "不改代码", "查源码", "看源码", "为什么", "原因", "原理", "机制", "权衡", "归属", "超时", "排查", "investigate", "read-only", "readonly", "why", "how", "trace", "architecture", "explain"],
    mermaid: "flowchart TD\n  qtype{\"1. 问题是否涉及历史设计动机？\"}\n  why[\"追踪源码 + 考证提交历史\"]\n  code[\"只读追踪目标子系统源码\"]\n  report[\"2. 产出架构说明或方案权衡对比表\"]\n  next{\"3. 调研是否紧接代码改动？\"}\n  done[\"交付只读结论收尾\"]\n  to_bug[[\"缺陷修复 · Bug fix\"]]\n  to_feat[[\"新功能开发 · Feature\"]]\n  qtype -->|\"问原因/演进\"| why\n  qtype -->|\"问机制/归属\"| code\n  why --> report\n  code --> report\n  report --> next\n  next -->|\"纯调研\"| done\n  next -->|\"转修缺陷\"| to_bug\n  next -->|\"转做特性\"| to_feat\n",
    nodeSkillMounts: {"why": ["why"], "code": ["how"], "report": ["unslop"]},
    builtinSkills: ["why", "unslop", "architect"],
    command: "moyu playbook get investigation",
  },
  {
    slug: "quick-research",
    stageId: "understand",
    titleZh: "轻量联网速查",
    titleEn: "Quick Research",
    shortDescZh: "单命令沙漏多源并行速查并输出动态对比表",
    shortDescEn: "Fast parallel multi-source lookup returning a concise comparison table in chat.",
    classification: { mutationMode: "read-only", workspacePolicy: "reuse-main", sessionPolicy: "reuse-preferred" },
    keywords: ["速查", "联网", "查资料", "选型", "对比表", "查库", "最新动态", "search", "lookup", "quick research", "compare", "library"],
    mermaid: "flowchart TD\n  search[\"1. 构造意图并单命令沙漏速查\"]\n  verify[\"2. Top-3 仓库自动验真 / 按需钻取\"]\n  synthesize[\"3. 输出动态对比表、避坑点与推荐\"]\n  escalate{\"4. 是否存在高风险分歧或需论文级溯源？\"}\n  done[\"直接结束并交付聊天结论\"]\n  deep[[\"建议升级 · Topic Research\"]]\n  search --> verify\n  verify --> synthesize\n  synthesize --> escalate\n  escalate -->|\"结论充分\"| done\n  escalate -->|\"需双钻深挖\"| deep\n",
    nodeSkillMounts: {"search": ["quick-research"], "synthesize": ["unslop"]},
    builtinSkills: ["quick-research", "topic-research", "unslop"],
    command: "moyu playbook get quick-research",
  },
  {
    slug: "question-graph",
    stageId: "understand",
    titleZh: "问题图谱持久检索",
    titleEn: "Question Graph",
    shortDescZh: "交互问题图谱、增量多源取证与边缘 Pivot 扩展",
    shortDescEn: "Persistent Mermaid question graph with incremental evidence and edge pivots.",
    classification: { mutationMode: "read-only", workspacePolicy: "reuse-main", sessionPolicy: "reuse-preferred" },
    keywords: ["问题图谱", "图谱", "知识库", "持久检索", "pivot", "question graph", "mermaid graph"],
    mermaid: "flowchart TD\n  draft[\"1. 起草 6–9 节点问题图谱并渲染至 Pele\"]\n  subgraph sg_qg_loop[\"持久知识库增量演进环 (.research/<slug>/)\"]\n    gate[\"2. 人工编辑门禁 → get_diagram → qgraph sync\"]\n    hydrate[\"3. 拓扑增量检索 (plan → quick.py → record)\"]\n    output[\"4. 编译人话 report.md + 长期检索索引\"]\n    pivot_chk{\"5. 是否标记 %% PIVOT 或需展开边缘节点？\"}\n  end\n  done[\"交付 .research/<slug>/ 知识库与结论\"]\n  pivot[\"提取 1-hop 种子 → 子图确认 → sync --merge\"]\n  draft --> gate\n  gate --> hydrate\n  hydrate --> output\n  output --> pivot_chk\n  pivot_chk -->|\"暂不展开\"| done\n  pivot_chk -->|\"标记 Pivot\"| pivot\n  pivot -.->|\"合并子图 · 增量水合\"| hydrate\n",
    nodeSkillMounts: {"hydrate": ["quick-research"], "output": ["unslop"]},
    builtinSkills: ["quick-research", "unslop", "topic-research"],
    command: "moyu playbook get question-graph",
  },
  {
    slug: "topic-research",
    stageId: "understand",
    titleZh: "深度主题调研",
    titleEn: "Topic Research",
    shortDescZh: "双钻状态机：多视角定纲、单文档取证与双轨审校",
    shortDescEn: "Double-diamond deep survey with verbatim quotes, audits, and cited report.md.",
    classification: { mutationMode: "read-only", workspacePolicy: "reuse-main", sessionPolicy: "reuse-preferred" },
    keywords: ["深度调研", "综述", "双钻", "找论文", "report.md", "文献", "topic research", "survey", "literature", "deep research"],
    mermaid: "flowchart TD\n  subgraph sg_diamond1[\"第一钻 (/topic-research-plan) · 发散理解 → 收束定纲\"]\n    init[\"S0. 立项定界 (brief.md)\"]\n    explore[\"S1–S2. 自适应锚定 + 正交轻探索\"]\n    judge_merge[\"S3. 查证式三桶 Judge 合并\"]\n    outline_gate{\"check-outline 0 错？\"}\n  end\n  subgraph sg_gather[\"第二钻·发散 2 (/topic-research) · 并行单文档取证 + Gap/反证轮\"]\n    gather[\"D1–D2. 并行精读与单文档抽取\"]\n    gap_gate{\"覆盖全部 Q 且有反证？\"}\n  end\n  subgraph sg_verify[\"第二钻·收束 2 (/topic-research) · 分节成稿与防回归双轨门禁\"]\n    synthesize[\"D4. 宏观分析、回填 [E#] 与分节写作\"]\n    audit[\"D5. 机械校验与独立直读原文审校\"]\n    audit_gate{\"0 错且审校全关闭？\"}\n  end\n  render[\"D6. 渲染报告与精简交付\"]\n  init --> explore\n  explore --> judge_merge\n  judge_merge --> outline_gate\n  outline_gate -.->|\"否 · 局部修补(<2次)\"| judge_merge\n  outline_gate -->|\"是 · 第一钻结束 (可 /compact)\"| gather\n  gather --> gap_gate\n  gap_gate -.->|\"否 · Gap + 反证补查\"| gather\n  gap_gate -->|\"是 · 发散 2 结束 (可 /compact)\"| synthesize\n  synthesize --> audit\n  audit --> audit_gate\n  audit_gate -.->|\"否 · 防回归局部补丁\"| synthesize\n  audit_gate -->|\"是 · 渲染交付\"| render\n",
    nodeSkillMounts: {"init": ["topic-research-plan"], "gather": ["topic-research"]},
    builtinSkills: ["topic-research-plan", "topic-research"],
    command: "moyu playbook get topic-research",
  },
  {
    slug: "html-brief",
    stageId: "understand",
    titleZh: "HTML 决策简报",
    titleEn: "HTML Brief",
    shortDescZh: "长文档转零温差、人话正交裁决的交互式 HTML 简报",
    shortDescEn: "Turn long PRDs or research into an interactive single-file decision brief.",
    classification: { mutationMode: "read-only", workspacePolicy: "reuse-main", sessionPolicy: "reuse-preferred" },
    keywords: ["简报", "html 简报", "决策简报", "prd", "html brief", "brief", "interactive report"],
    mermaid: "flowchart TD\n  intake[\"1. 盘点源材料与拍板问题\"]\n  subgraph sg_depack[\"CoT 温差解压与结构化表达\"]\n    ramp[\"2. 编写「零温差」首屏导读\"]\n    matrix[\"3. 构建人话正交裁决矩阵\"]\n    story[\"4. 模块拆解与因果故事线解压\"]\n  end\n  subgraph sg_gate[\"单文件装配与人话门禁返修环\"]\n    build[\"5. 装配单文件零依赖交互 HTML\"]\n    audit[\"6. 人话门禁与实机渲染验收\"]\n    gate{\"人话门禁与交互实测 0 违规？\"}\n  end\n  deliver[\"交付 .html 路径与 3 句人话结论\"]\n  intake --> ramp\n  ramp --> matrix\n  matrix --> story\n  story --> build\n  build --> audit\n  audit --> gate\n  gate -.->|\"否 · 清符号/补因果/修交互\"| build\n  gate -->|\"是 · 0 违规放行\"| deliver\n",
    nodeSkillMounts: {"audit": ["unslop", "bro"]},
    builtinSkills: ["unslop", "bro", "topic-research", "quick-research"],
    command: "moyu playbook get html-brief",
  },
  {
    slug: "session-pickup",
    stageId: "understand",
    titleZh: "会话断点续接",
    titleEn: "Session pickup",
    shortDescZh: "解析前序会话轨迹与分支进度，锁定断点直接续跑而不返工",
    shortDescEn: "Resume an interrupted branch or prior session trail from the exact breakpoint.",
    classification: { mutationMode: "read-only", workspacePolicy: "reuse-main", sessionPolicy: "reuse-preferred" },
    keywords: ["续接", "断点", "接着做", "前序会话", "恢复进度", "pickup", "resume", "handoff", "continue branch"],
    mermaid: "flowchart TD\n  trail[\"1. 解析前序 transcript、decisions.tsv 与分支\"]\n  diff[\"2. 计算「已完成 vs 待办」差集，锁定恢复点\"]\n  route{\"3. 路由剩余工作至对应目标 Playbook\"}\n  r_bug[[\"Bug fix\"]]\n  r_feat[[\"Feature\"]]\n  r_ship[[\"Shipping\"]]\n  prove[\"4. 在真实产物上核验继承的最终目标\"]\n  trail --> diff\n  diff --> route\n  route --> r_bug\n  route --> r_feat\n  route --> r_ship\n  r_bug --> prove\n  r_feat --> prove\n  r_ship --> prove\n",
    nodeSkillMounts: {},
    builtinSkills: [],
    command: "moyu playbook get session-pickup",
  },
  {
    slug: "prototype",
    stageId: "design",
    titleZh: "快速原型验证",
    titleEn: "Prototype",
    shortDescZh: "在隔离目录快速构建 2–3 套可切换原型辅助设计决策",
    shortDescEn: "Build 2-3 switchable isolated prototypes to settle a design decision fast.",
    classification: { mutationMode: "write", workspacePolicy: "new-worktree", sessionPolicy: "reuse-preferred" },
    keywords: ["原型", "快速原型", "对比原型", "草图", "方案验证", "prototype", "mockup", "spike", "compare ui"],
    mermaid: "flowchart TD\n  fork{\"1. 是否存在待决的交互或技术分叉？\"}\n  scratch[\"2. 在隔离草稿目录构建 2–3 套变体\"]\n  skip[[\"无分叉 · 直转 Feature\"]]\n  observe[\"3. 实机截图或计时观测各变体表现\"]\n  handoff[[\"4. 拍板后移交正式实现 · Feature\"]]\n  fork -->|\"有设计分叉\"| scratch\n  fork -->|\"方向已定\"| skip\n  scratch --> observe\n  observe -->|\"丢弃原型 · 进入正式开发\"| handoff\n",
    nodeSkillMounts: {"scratch": ["architect"]},
    builtinSkills: ["architect"],
    command: "moyu playbook get prototype",
  },
  {
    slug: "multi-phase-plan",
    stageId: "design",
    titleZh: "分阶段实施规划",
    titleEn: "Multi-phase plan",
    shortDescZh: "将大型改动拆解为依赖清晰、可逐个验证合入的 PR 序列",
    shortDescEn: "Split a large change into an ordered, verifiable PR dependency sequence.",
    classification: { mutationMode: "read-only", workspacePolicy: "reuse-main", sessionPolicy: "reuse-preferred" },
    keywords: ["分阶段", "拆解", "实施规划", "pr 序列", "大改动", "多阶段", "multi-phase", "plan", "roadmap", "stacked plan"],
    mermaid: "flowchart TD\n  size{\"1. 是否属于超过 2 个文件的复杂改动？\"}\n  proto[[\"2. 未知分叉先跑原型 · Prototype\"]]\n  skip[\"跳过规划直接停手说明\"]\n  plan[\"3. 编写含依赖拓扑的 PR 拆栈清单\"]\n  gates[\"4. 为每项绑定「单测 + 实机 + 性能」门禁\"]\n  size -->|\"复杂改造\"| proto\n  size -->|\"小改动\"| skip\n  proto -->|\"设计敲定\"| plan\n  plan --> gates\n",
    nodeSkillMounts: {},
    builtinSkills: [],
    command: "moyu playbook get multi-phase-plan",
  },
  {
    slug: "bug-fix",
    stageId: "debug",
    titleZh: "缺陷修复",
    titleEn: "Bug fix",
    shortDescZh: "真实环境复现，二分法定位根因并完成回归验证",
    shortDescEn: "Reproduce on the real surface, bisect the root cause, fix minimally, and verify.",
    classification: { mutationMode: "write", workspacePolicy: "two-phase", sessionPolicy: "reuse-preferred" },
    keywords: ["修 bug", "修复", "缺陷", "报错", "崩溃", "超时", "故障", "回归", "失败", "异常", "排查超时", "bug", "fix", "error", "crash", "timeout", "broken", "regression", "defect"],
    mermaid: "flowchart TD\n  repro[\"1. 真实表面复现缺陷\"]\n  subgraph sg_bisect[\"二分假设淘汰环 · Binary Search\"]\n    bisect[\"2. 提出假设、查历史并插桩取证\"]\n    found{\"已锁定唯一根因机制？\"}\n  end\n  cross{\"3. 修复是否跨函数/模块边界？\"}\n  arch[\"接口与边界定型\"]\n  local[\"直接进入局部修复\"]\n  fix[\"4. 委派最小修复并原表面复测\"]\n  cheap_test{\"5. 具备轻量本地测试路径？\"}\n  tdd[\"先红后绿有序提交\"]\n  skip_tdd[\"跳过单测 · 保留实机证据\"]\n  pr[[\"整理提交与创建 PR · Opening a PR\"]]\n  repro --> bisect\n  bisect --> found\n  found -.->|\"否 · 淘汰一半假设\"| bisect\n  found -->|\"是 · 机制实证\"| cross\n  cross -->|\"跨边界\"| arch\n  cross -->|\"局部内\"| local\n  arch --> fix\n  local --> fix\n  fix --> cheap_test\n  cheap_test -->|\"是\"| tdd\n  cheap_test -->|\"否\"| skip_tdd\n  tdd --> pr\n  skip_tdd --> pr\n",
    nodeSkillMounts: {"bisect": ["why"], "arch": ["architect"], "fix": ["blast-radius"], "tdd": ["tdd"]},
    builtinSkills: ["why", "architect", "tdd", "unslop", "no-comments", "interrogate"],
    command: "moyu playbook get bug-fix",
  },
  {
    slug: "perf-issue",
    stageId: "debug",
    titleZh: "性能问题优化",
    titleEn: "Perf issue",
    shortDescZh: "采集并核验基线数据，按成本由低到高针对性调优",
    shortDescEn: "Measure and verify a baseline trace, then optimize lowest-cost hypothesis first.",
    classification: { mutationMode: "write", workspacePolicy: "two-phase", sessionPolicy: "reuse-preferred" },
    keywords: ["性能", "卡顿", "延迟", "慢", "吞吐", "瓶颈", "优化", "内存占用", "perf", "performance", "slow", "latency", "bottleneck", "cpu", "memory"],
    mermaid: "flowchart TD\n  base[\"1. 采集真实负载基线 Trace 并验真\"]\n  subgraph sg_mantra[\"逐层尝试 · 达标即提前跳出\"]\n    mantra[\"2. 按「性能七诫」由廉至贵提出假设\"]\n    impl[\"3. 接口定型、委派修改并重采对比\"]\n    met{\"4. 实测对比已达成目标？\"}\n  end\n  pr[[\"附前后量化数据提 PR · Opening a PR\"]]\n  base --> mantra\n  mantra --> impl\n  impl --> met\n  met -.->|\"未达标 · 试下一准则\"| mantra\n  met -->|\"已达标 · 提前停止\"| pr\n",
    nodeSkillMounts: {"base": ["benchmark-checklist"], "impl": ["architect"]},
    builtinSkills: ["benchmark-checklist", "architect", "unslop", "no-comments"],
    command: "moyu playbook get perf-issue",
  },
  {
    slug: "hillclimb",
    stageId: "debug",
    titleZh: "指标渐进寻优",
    titleEn: "Hillclimb",
    shortDescZh: "冻结测量基准，单变量多轮实验，有效保留、无效回退",
    shortDescEn: "Freeze a benchmark harness and iterate single-variable experiments (keep/revert).",
    classification: { mutationMode: "write", workspacePolicy: "two-phase", sessionPolicy: "reuse-preferred" },
    keywords: ["寻优", "爬山", "跑分", "指标", "基准", "单变量", "实验", "优化", "hillclimb", "benchmark", "metric", "tuning", "ablation"],
    mermaid: "flowchart TD\n  metric[\"1. 锚定真实负载、唯一指标与停止断言\"]\n  harness[\"2. 构建并冻结基准测具与决策台账\"]\n  subgraph sg_hc[\"科学爬山实验环 · 遇平台期切换维度\"]\n    attempt[\"3. 提出机制假设并委派单变量改动\"]\n    check{\"4. 复测显著超噪且回归门禁全绿？\"}\n    keep[\"Keep · 单次原子提交并记账\"]\n    revert[\"Revert · 全量回滚并记账\"]\n    stop{\"5. 满足停止断言或已穷尽高价值思路？\"}\n  end\n  pr[[\"按采纳顺序提 PR · Opening a PR\"]]\n  metric --> harness\n  harness --> attempt\n  attempt --> check\n  check -->|\"是 · 有效\"| keep\n  check -->|\"否 · 无效/破坏\"| revert\n  keep --> stop\n  revert --> stop\n  stop -.->|\"否 · 下一假设 / 破平台期\"| attempt\n  stop -->|\"是 · 出环交付\"| pr\n",
    nodeSkillMounts: {"harness": ["benchmark-checklist", "show-me-your-work"]},
    builtinSkills: ["benchmark-checklist", "show-me-your-work", "unslop", "no-comments"],
    command: "moyu playbook get hillclimb",
  },
  {
    slug: "runtime-forensics",
    stageId: "debug",
    titleZh: "运行时动态取证",
    titleEn: "Runtime forensics",
    shortDescZh: "对运行中进程采集剖析信号并动态验证异常机制",
    shortDescEn: "Capture live runtime profiling signals and prove the anomaly dynamically.",
    classification: { mutationMode: "read-only", workspacePolicy: "reuse-main", sessionPolicy: "reuse-preferred" },
    keywords: ["运行时取证", "动态取证", "抓栈", "线上进程", "剖析信号", "runtime forensics", "live profile", "attach", "profiler"],
    mermaid: "flowchart TD\n  capture[\"1. 对活体进程抓取运行信号\"]\n  reduce[\"2. 子代理降噪收敛热点或 GC 保持链\"]\n  probe[\"3. 热插桩或 CDP eval 证实致病机制\"]\n  source[\"4. 映射至源码精确文件、符号与行号\"]\n  to_bug[[\"交接 · 缺陷修复 (Bug fix)\"]]\n  to_perf[[\"交接 · 性能优化 (Perf issue)\"]]\n  capture --> reduce\n  reduce --> probe\n  probe --> source\n  source -.->|\"逻辑缺陷\"| to_bug\n  source -.->|\"性能瓶颈\"| to_perf\n",
    nodeSkillMounts: {},
    builtinSkills: [],
    command: "moyu playbook get runtime-forensics",
  },
  {
    slug: "trace-forensics",
    stageId: "debug",
    titleZh: "离线快照取证",
    titleEn: "Trace forensics",
    shortDescZh: "结构化解析本地导出的性能剖析或内存快照文件",
    shortDescEn: "Parse local CPU profiles or heap snapshots into structured findings.",
    classification: { mutationMode: "read-only", workspacePolicy: "reuse-main", sessionPolicy: "reuse-preferred" },
    keywords: ["离线快照", "快照", "heap", "cpu profile", "trace", "flamegraph", "memory snapshot", "forensics"],
    mermaid: "flowchart TD\n  load[\"1. 识别快照格式并在子代理中隔离加载\"]\n  sqlite[\"2. 将采样帧/堆节点导入 SQLite 聚合查询\"]\n  attr[\"3. 定位热点调用栈并映射源码符号\"]\n  paired{\"4. 是否具备优化前后配对快照？\"}\n  diff[\"配对差分 · 确认为实证根因\"]\n  hypo[\"单快照 · 标明最强支撑假设\"]\n  to_bug[[\"交接 · 缺陷修复 (Bug fix)\"]]\n  to_perf[[\"交接 · 性能优化 (Perf issue)\"]]\n  load --> sqlite\n  sqlite --> attr\n  attr --> paired\n  paired -->|\"有前后双份\"| diff\n  paired -->|\"仅单份\"| hypo\n  diff -.-> to_bug\n  diff -.-> to_perf\n  hypo -.-> to_bug\n  hypo -.-> to_perf\n",
    nodeSkillMounts: {},
    builtinSkills: [],
    command: "moyu playbook get trace-forensics",
  },
  {
    slug: "feature",
    stageId: "build",
    titleZh: "新功能开发",
    titleEn: "Feature",
    shortDescZh: "确立数据结构与模块边界，完成实现与端到端验证",
    shortDescEn: "Establish types and module boundaries, build cleanly, and verify end-to-end.",
    classification: { mutationMode: "write", workspacePolicy: "new-worktree", sessionPolicy: "reuse-preferred" },
    keywords: ["新功能", "新增", "开发", "实现", "加上", "支持", "需求", "接入", "feature", "add", "build", "implement", "new feature"],
    mermaid: "flowchart TD\n  trace[\"1. 梳理受影响子系统与架构定型\"]\n  split{\"2. 吞吐检查：是否存在独立无共享切片？\"}\n  fanout[\"隔离工作区并行扇出\"]\n  serial[\"单主串行推进\"]\n  shapes{\"3. 是否存在多种合理实现形态？\"}\n  delegate[\"委派编码实现\"]\n  arena[\"多方案并行竞选并盲评融合\"]\n  verify[\"4. 真实表面验证与分步整理提交\"]\n  contested{\"5. 设计是否存在争议或高风险？\"}\n  interrogate[\"对抗式代码审查\"]\n  direct_pr[\"直接进入交付准备\"]\n  pr[[\"整理提交与创建 PR · Opening a PR\"]]\n  trace --> split\n  split -->|\"独立文件 / 层\"| fanout\n  split -->|\"共享状态\"| serial\n  fanout --> shapes\n  serial --> shapes\n  shapes -->|\"形态明确\"| delegate\n  shapes -->|\"多方案可比选\"| arena\n  delegate --> verify\n  arena --> verify\n  verify --> contested\n  contested -->|\"有争议\"| interrogate\n  contested -->|\"无争议\"| direct_pr\n  interrogate --> pr\n  direct_pr --> pr\n",
    nodeSkillMounts: {"trace": ["architect"], "arena": ["arena"], "interrogate": ["interrogate"]},
    builtinSkills: ["architect", "arena", "interrogate", "unslop", "no-comments"],
    command: "moyu playbook get feature",
  },
  {
    slug: "refactoring",
    stageId: "build",
    titleZh: "等价重构",
    titleEn: "Refactoring",
    shortDescZh: "先以测试锁定行为契约，重塑结构并实证前后等价",
    shortDescEn: "Pin behavior with tests, subtract dead code, reshape structure, prove equivalence.",
    classification: { mutationMode: "write", workspacePolicy: "new-worktree", sessionPolicy: "reuse-preferred" },
    keywords: ["重构", "等价重构", "解耦", "精简", "整理代码", "删死代码", "重命名", "refactor", "refactoring", "simplify", "extract", "restructure"],
    mermaid: "flowchart TD\n  pin[\"1. 编写特征测试/快照锁定现有行为\"]\n  target[\"2. 命名缺失领域结构与目标形态\"]\n  subtract[\"3. 先删死代码与单层包装\"]\n  move[\"4. 小步迁移并同波删除旧接口\"]\n  equiv[\"5. 真实产物等价性验证\"]\n  load{\"6. 阅读负担确实实质降低？\"}\n  revert[\"回滚该次重构\"]\n  pr[[\"按「减法→重组」提 PR · Opening a PR\"]]\n  pin --> target\n  target --> subtract\n  subtract --> move\n  move --> equiv\n  equiv --> load\n  load -->|\"否 · 未改善\"| revert\n  load -->|\"是 · 等价且更清晰\"| pr\n",
    nodeSkillMounts: {"pin": ["tdd"], "target": ["architect"], "move": ["blast-radius"]},
    builtinSkills: ["architect", "figure-it-out", "unslop", "no-comments"],
    command: "moyu playbook get refactoring",
  },
  {
    slug: "visual-parity",
    stageId: "build",
    titleZh: "视觉像素对齐",
    titleEn: "Visual parity",
    shortDescZh: "冻结视觉基线截图，逐组件迁移并比对至零像素偏差",
    shortDescEn: "Freeze visual baseline screenshots and migrate components to zero pixel drift.",
    classification: { mutationMode: "write", workspacePolicy: "new-worktree", sessionPolicy: "reuse-preferred" },
    keywords: ["视觉对齐", "像素对齐", "ui 迁移", "像素偏差", "视觉基线", "visual parity", "pixel", "screenshot diff", "css migration"],
    mermaid: "flowchart TD\n  baseline[\"1. 建立并冻结全状态视觉基线截图\"]\n  shared[\"2. 底层共享原语先行迁移\"]\n  subgraph sg_vp[\"每组件独立收敛环 · /browser + /goal\"]\n    migrate[\"3. 按组件隔离工作区并行迁移\"]\n    diff{\"4. 实机图像像素 diff 是否为 0？\"}\n  end\n  pr[[\"按安全批次提 PR · Opening a PR\"]]\n  baseline --> shared\n  shared --> migrate\n  migrate --> diff\n  diff -.->|\"diff ≠ 0 · 修正像素偏差\"| migrate\n  diff -->|\"diff = 0 · 全部通过\"| pr\n",
    nodeSkillMounts: {"migrate": ["no-comments", "unslop"]},
    builtinSkills: ["unslop", "no-comments"],
    command: "moyu playbook get visual-parity",
  },
  {
    slug: "opening-a-pr",
    stageId: "verify",
    titleZh: "整理提交与创建 PR",
    titleEn: "Opening a PR",
    shortDescZh: "重整原子提交、清理冗余注释并撰写高密度 PR 简报",
    shortDescEn: "Shape atomic commits, strip redundant comments, and open a crisp PR brief.",
    classification: { mutationMode: "write", workspacePolicy: "new-worktree", sessionPolicy: "reuse-preferred" },
    keywords: ["提 pr", "创建 pr", "整理提交", "原子提交", "pull request", "open pr", "commit", "pr brief"],
    mermaid: "flowchart TD\n  wt[\"1. 隔离工作区并重整为有序小提交\"]\n  clean[\"2. 清理冗余注释并精炼差异文案\"]\n  desc[\"3. 编写 40 行内六节简报并创建正式 PR\"]\n  wt --> clean\n  clean --> desc\n",
    nodeSkillMounts: {"clean": ["no-comments", "unslop"], "desc": ["technical-writing"]},
    builtinSkills: ["unslop", "no-comments", "technical-writing"],
    command: "moyu playbook get opening-a-pr",
  },
  {
    slug: "babysit",
    stageId: "verify",
    titleZh: "PR 值守跟进",
    titleEn: "Babysit",
    shortDescZh: "自动跟进评审意见与 CI 失败直至可合并状态，不越权合入",
    shortDescEn: "Follow up on review comments and CI failures until merge-ready without auto-merging.",
    classification: { mutationMode: "write", workspacePolicy: "new-worktree", sessionPolicy: "reuse-preferred" },
    keywords: ["值守", "ci 失败", "评审意见", "跟进 pr", "babysit", "watch ci", "review feedback"],
    mermaid: "flowchart TD\n  mode{\"1. 首行声明值守模式\"}\n  check[\"check · 单次巡检汇报\"]\n  threads[\"threads-only · 只清评论\"]\n  drive[\"drive · 循环推至可合并\"]\n  conflict{\"2. 是否存在分支冲突或基线过期？\"}\n  stop_rebase[\"立即汇报需变基分支并停手\"]\n  triage[\"3. 甄别评论推送修复并修复自身 CI\"]\n  ready[\"4. 停在可合并状态等待人工批准\"]\n  mode --> check\n  mode --> threads\n  mode --> drive\n  threads --> conflict\n  drive --> conflict\n  conflict -->|\"有冲突 · 短路\"| stop_rebase\n  conflict -->|\"无冲突\"| triage\n  triage -.->|\"drive · 下一轮 watch-pr\"| conflict\n  triage -->|\"线程清空且 CI 全绿\"| ready\n",
    nodeSkillMounts: {},
    builtinSkills: [],
    command: "moyu playbook get babysit",
  },
  {
    slug: "shipping",
    stageId: "verify",
    titleZh: "独立验收与合入",
    titleEn: "Shipping",
    shortDescZh: "指派未参与编码的独立验收员逐个实测 PR，自底向上安全合入",
    shortDescEn: "Dispatch independent blind verifiers per PR and merge safely bottom-up.",
    classification: { mutationMode: "read-only", workspacePolicy: "reuse-main", sessionPolicy: "fresh-blind" },
    keywords: ["独立验收", "合入", "合并", "发布", "盲审合并", "ship", "shipping", "merge", "blind verify"],
    mermaid: "flowchart TD\n  verifiers[\"1. 为每个 PR 派出未参与编码的独立验收员\"]\n  ceiling[\"2. 计算自栈底连续 PASS 的最高水位线\"]\n  subgraph sg_ship[\"自底向上逐个合入循环\"]\n    patchid{\"3. 核对 git patch-id：补丁是否漂移？\"}\n    reverify[\"实质变动 · 触发重新验收\"]\n    merge[\"4. 合并栈底 PR 并确认主干 MERGED\"]\n    done{\"5. 已合并至连续通过水位线？\"}\n  end\n  report[\"6. 停止并汇报各 PR 验收与合入结果\"]\n  verifiers --> ceiling\n  ceiling --> patchid\n  patchid -->|\"有实质变动\"| reverify\n  patchid -->|\"补丁等价\"| merge\n  reverify -->|\"复验 PASS\"| merge\n  merge --> done\n  done -.->|\"否 · 处理下一个 PR\"| patchid\n  done -->|\"是 · 抵达水位线\"| report\n",
    nodeSkillMounts: {},
    builtinSkills: [],
    command: "moyu playbook get shipping",
  },
  {
    slug: "autonomous-run",
    stageId: "autopilot",
    titleZh: "目标驱动自主运行",
    titleEn: "Autonomous run",
    shortDescZh: "设定可证伪的退出断言，持续迭代验证并记录台账直至达标",
    shortDescEn: "Iterate against falsifiable exit assertions with logged evidence until done.",
    classification: { mutationMode: "write", workspacePolicy: "new-worktree", sessionPolicy: "reuse-preferred" },
    keywords: ["自主运行", "长时运行", "过夜", "退出断言", "autonomous", "overnight", "goal loop", "unattended"],
    mermaid: "flowchart TD\n  pred[\"1. 定义机器可判定的退出断言\"]\n  wake{\"2. 是否有明确外部等待事件（CI / 合并）？\"}\n  ev_wake[\"后台事件监听 + schedule 兜底\"]\n  hb_wake[\"固定间隔 schedule 心跳唤醒\"]\n  subgraph sg_auto[\"自主收敛迭代环 · 顺手修障不卡壳\"]\n    iter[\"3. 最小改动 → 验证断言 → 推进留/无效撤\"]\n    met{\"4. 退出断言已满足？\"}\n  end\n  cleanup[\"5. 取消全部 schedule 定时器并交付报告\"]\n  pred --> wake\n  wake -->|\"有事件\"| ev_wake\n  wake -->|\"无事件\"| hb_wake\n  ev_wake --> iter\n  hb_wake --> iter\n  iter --> met\n  met -.->|\"否 · 继续推进 / 遇平台换路\"| iter\n  met -->|\"是 · 达标停机\"| cleanup\n",
    nodeSkillMounts: {"iter": ["show-me-your-work"]},
    builtinSkills: ["show-me-your-work"],
    command: "moyu playbook get autonomous-run",
  },
  {
    slug: "autopilot-stack",
    stageId: "autopilot",
    titleZh: "多 PR 自动推进（人工合入）",
    titleEn: "Autopilot-stack",
    shortDescZh: "多工作区并行完成开发与独立验收，停在待合并状态移交人工",
    shortDescEn: "Deliver stacked PRs in parallel through blind review, leaving merges to humans.",
    classification: { mutationMode: "write", workspacePolicy: "new-worktree", sessionPolicy: "reuse-preferred" },
    keywords: ["多 pr", "并行 pr", "人工合入", "自动推进", "autopilot stack", "stacked pr", "parallel pr"],
    mermaid: "flowchart TD\n  base[[\"复用 Autopilot-full 并行开发与验收框架\"]]\n  dep{\"PR 之间是否存在上下游代码依赖？\"}\n  stack[\"堆叠基于父 PR 分支\"]\n  trunk[\"直接独立基于主干并行\"]\n  freeze[\"独立验收 PASS 且 CI 全绿后立即冻结\"]\n  report[\"交付各 PR 验收结论清单\"]\n  base --> dep\n  dep -->|\"有依赖\"| stack\n  dep -->|\"相互独立\"| trunk\n  stack --> freeze\n  trunk --> freeze\n  freeze --> report\n",
    nodeSkillMounts: {"report": ["ketchup"]},
    builtinSkills: ["ketchup", "unslop", "no-comments"],
    command: "moyu playbook get autopilot-stack",
  },
  {
    slug: "autopilot-full",
    stageId: "autopilot",
    titleZh: "多 PR 全自动交付",
    titleEn: "Autopilot-full",
    shortDescZh: "并行完成队列开发、PR 跟进与异源独立验收，通过后自动合入",
    shortDescEn: "Run parallel stacked PRs end-to-end and auto-merge after blind verification.",
    classification: { mutationMode: "write", workspacePolicy: "new-worktree", sessionPolicy: "reuse-preferred" },
    keywords: ["全自动交付", "全自动", "自动合入", "autopilot full", "auto merge", "end-to-end autopilot"],
    mermaid: "flowchart TD\n  gate[\"1. 确认操作员授权边界与队列范围\"]\n  subgraph sg_apf[\"Swarm 并行扇出 (独立基于主干，不堆叠)\"]\n    o1[\"Owner 1 (隔离工作区)\"]\n    on[\"Owner N (隔离工作区)\"]\n  end\n  verify[\"3. 异源独立验收员实机复核\"]\n  verdict{\"4. 独立验收 PASS 且变基后检查全绿？\"}\n  merge[\"5. 合入主干并由协调层心跳巡检\"]\n  report[\"6. 输出全队列交付简报并清理定时器\"]\n  gate --> o1\n  gate --> on\n  o1 --> verify\n  on --> verify\n  verify --> verdict\n  verdict -.->|\"FAIL · 打回修复\"| o1\n  verdict -->|\"PASS · 签字放行\"| merge\n  merge --> report\n",
    nodeSkillMounts: {"o1": ["show-me-your-work"], "on": ["no-comments", "unslop"], "report": ["ketchup"]},
    builtinSkills: ["ketchup", "unslop", "no-comments", "show-me-your-work"],
    command: "moyu playbook get autopilot-full",
  },
  {
    slug: "pause-safely",
    stageId: "autopilot",
    titleZh: "安全暂停与封存",
    titleEn: "Pause safely",
    shortDescZh: "在原子边界干净停机，保存本地提交并生成冷启动恢复档案",
    shortDescEn: "Stop cleanly at an atomic boundary with local commits and a resume dossier.",
    classification: { mutationMode: "write", workspacePolicy: "new-worktree", sessionPolicy: "reuse-preferred" },
    keywords: ["安全暂停", "封存", "收工", "冷启动", "保存进度", "pause", "park", "checkpoint", "stop cleanly"],
    mermaid: "flowchart TD\n  stop[\"1. 收尾当前原子步并取消嵌套子代理\"]\n  wip[\"2. 将未提交变更固化为清晰 wip: 提交\"]\n  note[\"3. 写入磁盘恢复备忘录并汇报首步动作\"]\n  stop --> wip\n  wip --> note\n",
    nodeSkillMounts: {"note": ["show-me-your-work"]},
    builtinSkills: ["show-me-your-work"],
    command: "moyu playbook get pause-safely",
  },
  {
    slug: "worktree-cleanup",
    stageId: "autopilot",
    titleZh: "工作树安全清理",
    titleEn: "Worktree cleanup",
    shortDescZh: "审计并清理已合入且无活跃会话占用的陈旧 git worktree",
    shortDescEn: "Audit and safely remove stale merged git worktrees with no live sessions.",
    classification: { mutationMode: "write", workspacePolicy: "new-worktree", sessionPolicy: "reuse-preferred" },
    keywords: ["清理 worktree", "工作树清理", "陈旧 worktree", "删除分支", "gc", "worktree cleanup", "prune", "stale worktree"],
    mermaid: "flowchart TD\n  audit[\"1. 运行 worktree-audit.sh 扫描全部分支副本\"]\n  check_chat[\"2. 并行检索活跃会话 transcript 核实占用\"]\n  safe{\"3. 是否已合入、无未提交改动且无活跃占用？\"}\n  pause[\"暂停并展示 diff 请示人工\"]\n  prune[\"4. 安全移除并 git worktree prune\"]\n  audit --> check_chat\n  check_chat --> safe\n  safe -->|\"存在 wip / 在用\"| pause\n  safe -->|\"干净且已合入\"| prune\n",
    nodeSkillMounts: {},
    builtinSkills: [],
    command: "moyu playbook get worktree-cleanup",
  },
  {
    slug: "authoring-a-skill",
    stageId: "autopilot",
    titleZh: "编写与校验技能",
    titleEn: "Authoring a skill",
    shortDescZh: "按规范编写或修订 SKILL.md，校验元数据与跨文件引用",
    shortDescEn: "Author or revise SKILL.md with valid metadata and verified cross-links.",
    classification: { mutationMode: "write", workspacePolicy: "new-worktree", sessionPolicy: "reuse-preferred" },
    keywords: ["编写技能", "写技能", "创建 skill", "修订 skill", "skill.md", "author skill", "write skill"],
    mermaid: "flowchart TD\n  write[\"1. 按原生规范撰写精炼 SKILL.md\"]\n  validate[\"2. 校验 YAML frontmatter 与跨文件链接\"]\n  struct{\"3. 技能规则是否包含结构化可测约束？\"}\n  add_test[\"补充自动化测试用例\"]\n  skip_test[\"主观类规范跳过单测\"]\n  pr[[\"整理提交与创建 PR · Opening a PR\"]]\n  write --> validate\n  validate --> struct\n  struct -->|\"是 · 结构化\"| add_test\n  struct -->|\"否 · 主观偏好\"| skip_test\n  add_test --> pr\n  skip_test --> pr\n",
    nodeSkillMounts: {},
    builtinSkills: ["unslop", "no-comments"],
    command: "moyu playbook get authoring-a-skill",
  },
  {
    slug: "eval",
    stageId: "autopilot",
    titleZh: "技能双盲评测",
    titleEn: "Eval",
    shortDescZh: "预注册对照消融、双盲评审与轨迹防污染审计",
    shortDescEn: "Run pre-registered ablation evals with blind judging and contamination audits.",
    classification: { mutationMode: "read-only", workspacePolicy: "reuse-main", sessionPolicy: "fresh-blind" },
    keywords: ["评测", "双盲评测", "消融", "评估技能", "eval", "ablation", "blind judge"],
    mermaid: "flowchart TD\n  frame[\"1. 预注册对照/负对照、消融臂与判定阈值\"]\n  subgraph sg_eval[\"双盲隔离并行扇出 · 候选互不知情\"]\n    c1[\"对照/变体臂 1 (k≥2 独立分支)\"]\n    cn[\"对照/变体臂 N (k≥2 独立分支)\"]\n  end\n  judge[\"3A. 确定性校验 + 跨厂商双向换序盲评\"]\n  audit[\"3B. 核查 transcript 依从性与零污染\"]\n  synth[\"4. 人工通读 + 盲评配对，裁决晋级/裁剪/驳回\"]\n  frame --> c1\n  frame --> cn\n  c1 --> judge\n  cn --> judge\n  c1 --> audit\n  cn --> audit\n  judge --> synth\n  audit --> synth\n",
    nodeSkillMounts: {"judge": ["arena"]},
    builtinSkills: ["arena"],
    command: "moyu playbook get eval",
  },
];

export const SLASH_SKILLS: readonly SlashSkillEntry[] = [
  {
    id: "how",
    slash: "/how",
    slotId: "ask-explain",
    titleZh: "运行机制剖析",
    titleEn: "How",
    shortDescZh: "梳理子系统架构、运行时链路与模块职责边界",
    shortDescEn: "Explain subsystem architecture, runtime flow, and module ownership.",
    whenToUseZh: "改动前理清目标模块当前的运行流程、分层职责，或判断新增逻辑应当归属哪一层。",
    whenToUseEn: "Use before modifying an unfamiliar module to map runtime paths and ownership.",
    keywords: ["怎么工作", "运行机制", "调用链", "模块职责", "放哪一层", "架构说明", "how", "mechanism", "walkthrough", "ownership", "layering"],
  },
  {
    id: "why",
    slash: "/why",
    slotId: "ask-explain",
    titleZh: "设计动机溯源",
    titleEn: "Why",
    shortDescZh: "考证 Git 历史与 PR 记录，还原设计初衷与权衡",
    shortDescEn: "Trace git history and PR context to recover design rationale and tradeoffs.",
    whenToUseZh: "面对看似反直觉的实现、特殊阈值或疑似历史回归时，检索提交记录还原当时的真实决策背景。",
    whenToUseEn: "Use on surprising thresholds, constraints, or regressions to recover original rationale.",
    keywords: ["为什么", "设计动机", "历史原因", "演进", "提交历史", "权衡", "阈值", "why", "rationale", "history", "git blame", "tradeoff"],
  },
  {
    id: "teach",
    slash: "/teach",
    slotId: "ask-explain",
    titleZh: "系统全景精讲",
    titleEn: "Teach",
    shortDescZh: "融汇运行机制与历史动机，结合图表清晰讲透系统",
    shortDescEn: "Combine /how and /why with diagrams for a complete plain-language walkthrough.",
    whenToUseZh: "希望彻底理解复杂模块或大规模变更时使用，联动 `/how` 与 `/why` 并配以直观图表系统化呈现。",
    whenToUseEn: "Use when you want a deep, structured explanation combining runtime flow and history.",
    keywords: ["讲透", "教会我", "全景精讲", "系统讲解", "解释一下", "teach", "explain thoroughly", "mental model"],
  },
  {
    id: "bro",
    slash: "/bro",
    slotId: "ask-explain",
    titleZh: "通俗白话重述",
    titleEn: "Bro",
    shortDescZh: "剥离晦涩行话，用平实直观的日常语言重述上一条回复",
    shortDescEn: "Restate the last message in plain everyday language with zero jargon.",
    whenToUseZh: "当上一条技术分析过于抽象或术语密集时，将其转换为零专业黑话的直白表述。",
    whenToUseEn: "Use when a technical explanation is dense or jargon-heavy and needs plain speech.",
    keywords: ["人话", "白话", "通俗", "不要黑话", "重述", "plain language", "no jargon", "bro", "eli5"],
  },
  {
    id: "in-your-own-words",
    slash: "/in-your-own-words",
    slotId: "ask-explain",
    titleZh: "目标复述确认",
    titleEn: "In Your Own Words",
    shortDescZh: "动工前先复述你的目标与核心问题，确保理解一致",
    shortDescEn: "Restate the user goals and core problem before acting.",
    whenToUseZh: "需求背景较复杂时，要求 Agent 在修改代码前先用简洁语言复述问题本质与预期目标，避免方向偏差。",
    whenToUseEn: "Use before starting work to confirm shared understanding of goals and scope.",
    keywords: ["复述", "用你的话", "对齐目标", "理解一致", "in your own words", "restate goal"],
  },
  {
    id: "sharpen",
    slash: "/sharpen",
    slotId: "ask-explain",
    titleZh: "提示词精炼",
    titleEn: "Sharpen",
    shortDescZh: "深化问题定义与可验证边界并重写提示词，不直接执行",
    shortDescEn: "Deepen problem framing and verifiable boundaries into a sharper prompt.",
    whenToUseZh: "在启动复杂任务前，先将粗略的需求草稿淬炼为目标明确、完成标准可判定的高质量提示词。",
    whenToUseEn: "Use to turn a rough request into a deeper, verifiable prompt before execution.",
    keywords: ["打磨提示词", "精炼提示词", "改写提示词", "深化问题", "sharpen", "prompt refine", "deepen prompt"],
  },
  {
    id: "reframe",
    slash: "/reframe",
    slotId: "ask-explain",
    titleZh: "专业术语重构",
    titleEn: "Reframe",
    shortDescZh: "引入领域标准术语与邻近学科成熟范式重写需求",
    shortDescEn: "Borrow exact terms and neighboring-field paradigms to rewrite the prompt.",
    whenToUseZh: "能描述预期效果但缺少精确行业词汇时，协助匹配计算机及邻近领域的标准概念与成熟解法并重构表述。",
    whenToUseEn: "Use to anchor vague descriptions with canonical engineering terms and patterns.",
    keywords: ["专业术语", "重构表述", "术语重写", "行业叫法", "reframe", "terminology", "paradigm"],
  },
  {
    id: "recall",
    slash: "/recall",
    slotId: "ask-explain",
    titleZh: "跨会话上下文回溯",
    titleEn: "Recall",
    shortDescZh: "整合近期会话记录与 Git 状态，生成当前课题进展简报",
    shortDescEn: "Reconstruct recent context across conversations and git history.",
    whenToUseZh: "开启新对话后，从近期历史会话、分支提交与问题记录中快速重建某一课题的工作上下文。",
    whenToUseEn: "Use when resuming a topic spanning multiple past sessions and branches.",
    keywords: ["回溯", "之前做过", "近期进展", "跨会话", "回忆", "recall", "recent work", "where did i leave off"],
  },
  {
    id: "ketchup",
    slash: "/ketchup",
    slotId: "trace-verify",
    titleZh: "当前会话进展同步",
    titleEn: "Ketchup",
    shortDescZh: "简明汇总本对话最新变更及等待人工裁决的事项",
    shortDescEn: "Summarize what changed in this chat since the last message plus open calls.",
    whenToUseZh: "当前会话执行多轮操作后，快速了解最新改动摘要及所有待你拍板的选择项。",
    whenToUseEn: "Use to catch up strictly on this conversation and pending decisions.",
    keywords: ["同步进展", "刚刚改了啥", "本对话变更", "待决事项", "catch up", "ketchup", "status update"],
  },
  {
    id: "ketchup-video",
    slash: "/ketchup-video",
    slotId: "trace-verify",
    titleZh: "进展同步视频简报",
    titleEn: "Ketchup Video",
    shortDescZh: "生成带字幕幻灯片短视频汇总当前进展与待决项",
    shortDescEn: "Generate a short subtitled slide video catching up on chat changes.",
    whenToUseZh: "与 `/ketchup` 用途相同，额外将变更脉络渲染为简短的带字幕幻灯片视频。",
    whenToUseEn: "Use when a quick visual slide video recap is easier to scan than text.",
    keywords: ["视频简报", "进展视频", "字幕幻灯片", "ketchup video", "video recap"],
  },
  {
    id: "interrogate",
    slash: "/interrogate",
    slotId: "trace-verify",
    titleZh: "对抗式代码审查",
    titleEn: "Interrogate",
    shortDescZh: "多路评审对抗验证，仅保留经真实运行证实的缺陷",
    shortDescEn: "Adversarial branch review keeping only defects proven by a real run.",
    whenToUseZh: "合入前派出多路独立评审员设法击穿当前变更或设计，淘汰缺乏运行证据的主观臆测与风格琐事。",
    whenToUseEn: "Use to stress-test a branch diff with adversarial checks backed by real runs.",
    keywords: ["对抗式审查", "对抗审查", "审查代码", "挑刺", "找盲点", "波及", "调用方", "影响面", "diff 审查", "review", "interrogate", "adversarial review", "challenge", "blind spots", "audit diff"],
  },
  {
    id: "blast-radius",
    slash: "/blast-radius",
    slotId: "trace-verify",
    titleZh: "变更影响面分析",
    titleEn: "Blast Radius",
    shortDescZh: "追踪 diff 之外受波及的依赖方并运行代码证实安全性",
    shortDescEn: "Find callers affected outside the diff and prove safety by running code.",
    whenToUseZh: "修改公共基础模块或看似微小的底层逻辑后，排查 diff 之外的隐式调用链，并通过实际运行验证安全前提成立。",
    whenToUseEn: "Use after editing shared modules or subtle logic to verify callers outside the diff.",
    keywords: ["波及", "波及哪些调用方", "调用方", "影响面", "影响范围", "变更影响", "改动会波及", "上游依赖", "下游调用", "谁在调用", "依赖方", "blast radius", "blast-radius", "callers", "impact", "ripple", "what could this break", "affected callers"],
  },
  {
    id: "benchmark-checklist",
    slash: "/benchmark-checklist",
    slotId: "trace-verify",
    titleZh: "基准测试核验清单",
    titleEn: "Benchmark Checklist",
    shortDescZh: "七维审视压测结果，排除缓存、限流与空跑造成的测量假象",
    shortDescEn: "Vet performance measurements across 7 checks before trusting numbers.",
    whenToUseZh: "在采信或汇报性能提速与退化数据前，逐项核查瓶颈因子、参数调优、限额、静默错误、可重复性与有效负载。",
    whenToUseEn: "Use before reporting or acting on any benchmark speedup or regression.",
    keywords: ["基准核验", "压测核验", "测速核验", "提速真伪", "缓存假象", "benchmark checklist", "verify benchmark", "perf measurement"],
  },
  {
    id: "statechart",
    slash: "/statechart",
    slotId: "trace-verify",
    titleZh: "状态机与证明可视化",
    titleEn: "Statechart",
    shortDescZh: "校验 TLA+ 状态模型或 Lean 4 证明并绘图",
    shortDescEn: "Check a TLA+ model or Lean 4 proof and render it as a diagram.",
    whenToUseZh: "对 TLA+ 状态模型运行 TLC 校验并绘制违规最短路径图，或编译 Lean 4 定理证明为引理依赖图与证明树，标记 sorry 缺口、失败步骤、native 代码与自定义公理。",
    whenToUseEn: "Use to run TLC on TLA+ specs or inspect Lean 4 lemma/proof trees visually.",
    keywords: ["状态机", "模型检测", "tla+", "lean 4", "证明树", "形式化图", "statechart", "tlc", "lean4"],
  },
  {
    id: "show-me-your-work",
    slash: "/show-me-your-work",
    slotId: "trace-verify",
    titleZh: "决策轨迹记录与审计",
    titleEn: "Show Me Your Work",
    shortDescZh: "维护结构化决策日志并与会话真实 transcript 交叉对账",
    shortDescEn: "Maintain a TSV decision trail audited against the live transcript.",
    whenToUseZh: "在长周期或自主运行任务中维护 TSV 决策台账（变更、依据、证据、结论），并支持事后与真实运行记录核对。",
    whenToUseEn: "Use on long unattended runs to keep an auditable TSV decision ledger.",
    keywords: ["决策日志", "台账", "tsv 日志", "审计轨迹", "show me your work", "decision log", "audit trail"],
  },
  {
    id: "no-comments",
    slash: "/no-comments",
    slotId: "clean-refine",
    titleZh: "冗余注释清理",
    titleEn: "No Comments",
    shortDescZh: "剥离重复代码表象的无效注释，标记需重构简化的补丁逻辑",
    shortDescEn: "Strip redundant comments and flag workaround code without editing behavior.",
    whenToUseZh: "提交前调用 `comment-sicko` 清除无信息增量的冗余注释、识别应通过重构消除的绕弯代码，并将隐性约束下沉至类型或检查。",
    whenToUseEn: "Use before review to remove noisy comments and highlight refactor targets.",
    keywords: ["删注释", "清理注释", "冗余注释", "注释清理", "no comments", "strip comments", "remove comments"],
  },
  {
    id: "no-prose",
    slash: "/no-prose",
    slotId: "clean-refine",
    titleZh: "Agent 文档去冗余与盲测裁剪",
    titleEn: "No Prose",
    shortDescZh: "将 Agent 文档规则编码为检查并盲测消融裁剪冗文",
    shortDescEn: "Replace enforceable agent prose with checks and ablate remaining text.",
    whenToUseZh: "审计仓库内给 Agent 看的非结构化 Markdown（AGENTS.md、GEMINI.md、规则与技能），先将可机械执行的条款转为类型/Lint/测试并删重，再对剩余散文做 3-arm 盲测消融裁剪。",
    whenToUseEn: "Use to audit bloated AGENTS.md or skill prose and encode checks in tooling.",
    keywords: ["去冗余", "文档裁剪", "消融", "精简规则", "agents.md", "no prose", "prune prose", "ablate docs"],
  },
  {
    id: "unslop",
    slash: "/unslop",
    slotId: "clean-refine",
    titleZh: "去除 AI 套话",
    titleEn: "Unslop",
    shortDescZh: "删减空泛铺垫、生硬排比与模板化修辞，保持行文洗练",
    shortDescEn: "Cut filler, boilerplate transitions, and AI tells from any writing.",
    whenToUseZh: "审校文档、PR 描述或回复文本，剔除典型的生成式废话与冗余连接词，保留高信息密度表述。",
    whenToUseEn: "Use to tighten READMEs, PR descriptions, or replies into dense clear prose.",
    keywords: ["去套话", "ai 套话", "废话", "去 ai 味", "行文洗练", "unslop", "de-slop", "concise writing"],
  },
  {
    id: "technical-writing",
    slash: "/technical-writing",
    slotId: "clean-refine",
    titleZh: "技术文档写作规范",
    titleEn: "Technical Writing",
    shortDescZh: "遵循专业工程体裁与开发者标准撰写文档",
    shortDescEn: "Apply Diataxis, Google style, and STE clarity to docs and PR briefs.",
    whenToUseZh: "编写或重构 README、架构 RFC、使用指南、PR 描述与提交信息时应用专业工程写作规范。",
    whenToUseEn: "Use when authoring or reviewing RFCs, guides, PR briefs, or commit notes.",
    keywords: ["技术文档", "readme", "rfc", "写作规范", "pr 描述", "commit 规范", "technical writing", "docs style"],
  },
  {
    id: "correct",
    slash: "/correct",
    slotId: "clean-refine",
    titleZh: "高频错误结构化防呆",
    titleEn: "Correct",
    shortDescZh: "通过架构、类型、Lint 或测试从结构上根绝重复性失误",
    shortDescEn: "Prevent recurring agent mistakes via architecture, types, lints, then tests.",
    whenToUseZh: "当发现 Agent 在仓库内反复出现同类错误时，按「架构 → 类型 → 带修复指引的 Lint → 测试 → 文档」优先级将其在结构层面彻底拦截。",
    whenToUseEn: "Use right after repeating a mistake so tooling catches it structurally next time.",
    keywords: ["防呆", "重复犯错", "结构化拦截", "lint", "规范固化", "correct", "prevent mistake", "recurring error"],
  },
  {
    id: "reflect",
    slash: "/reflect",
    slotId: "clean-refine",
    titleZh: "会话复盘与规则沉淀",
    titleEn: "Reflect",
    shortDescZh: "提炼本轮对话中具复用价值的经验并转化为技能修订",
    shortDescEn: "Extract durable learnings from this session into concrete skill edits.",
    whenToUseZh: "完成复杂任务后，从当前会话轨迹中提取能实质改善未来决策的要点，沉淀为对现有技能的精确更新。",
    whenToUseEn: "Use after a complex task lands to capture reusable workflow improvements.",
    keywords: ["复盘", "沉淀经验", "会话复盘", "固化技能", "reflect", "retrospective", "lessons learned"],
  },
  {
    id: "automate-me",
    slash: "/automate-me",
    slotId: "clean-refine",
    titleZh: "提炼个人工作流模式",
    titleEn: "Automate Me",
    shortDescZh: "从近期会话记录中归纳个人协作习惯并生成专属 mode 技能",
    shortDescEn: "Draft a personal -mode skill from recent session habits and transcripts.",
    whenToUseZh: "分析你过往的提问方式与审阅偏好，自动起草或更新贴合你个人工程风格的定制模式技能。",
    whenToUseEn: "Use to codify your personal working preferences into a reusable mode skill.",
    keywords: ["个人模式", "工作流习惯", "定制 mode", "automate me", "capture style"],
  },
  {
    id: "architect",
    slash: "/architect",
    slotId: "build-test",
    titleZh: "接口与架构定型",
    titleEn: "Architect",
    shortDescZh: "编码前先确立核心类型、函数签名与模块职责边界",
    shortDescEn: "Sketch core types, signatures, and module boundaries before coding.",
    whenToUseZh: "跨函数或跨模块开发前，先行敲定调用方式、类型契约与目录结构，防止直接写代码锁死错误形态。",
    whenToUseEn: "Use before writing cross-module code so types and interfaces stay clean.",
    keywords: ["架构定型", "接口契约", "类型设计", "模块边界", "先设计", "architect", "design interface", "module structure", "signatures"],
  },
  {
    id: "arena",
    slash: "/arena",
    slotId: "build-test",
    titleZh: "多方案并行竞选",
    titleEn: "Arena",
    shortDescZh: "并行生成多套候选实现，经交叉盲评择优并融合长处",
    shortDescEn: "Run parallel candidate implementations, judge blindly, and graft strengths.",
    whenToUseZh: "面对无现成先例的关键设计或交互时，并行启动多个独立候选实现，基于具体评审标准选定底座并吸纳各家所长。",
    whenToUseEn: "Use on open-ended design problems where one first draft would lock in the wrong shape.",
    keywords: ["多方案竞选", "并行竞选", "盲评择优", "候选对比", "arena", "parallel candidates", "compete"],
  },
  {
    id: "tdd",
    slash: "/tdd",
    slotId: "build-test",
    titleZh: "测试驱动修复",
    titleEn: "TDD",
    shortDescZh: "具备轻量本地测试路径时，严格先写失败测试再做最小修复",
    shortDescEn: "Write a failing test first when a cheap local test path exists, then fix.",
    whenToUseZh: "当缺陷或需求具备低成本本地测试入口时，先编写稳定复现问题的失败断言，再实施最小化修改使其通过。",
    whenToUseEn: "Use when a bug or feature has a fast local test harness to pin red-to-green.",
    keywords: ["先写测试", "测试驱动", "红绿", "回归测试", "失败测试", "tdd", "failing test", "regression test"],
  },
  {
    id: "figure-it-out",
    slash: "/figure-it-out",
    slotId: "build-test",
    titleZh: "复杂工程推演规划",
    titleEn: "Figure It Out",
    shortDescZh: "针对无现成模板的大型迁移或跨层改造定制可审计方案",
    shortDescEn: "Design an auditable playbook with hypothesis loops for large migrations.",
    whenToUseZh: "面对跨越多个子系统、常规 Playbook 难以覆盖的大规模工程，量身设计含假设验证循环与决策记录的执行方案。",
    whenToUseEn: "Use for ambitious cross-layer migrations when no narrower playbook fits.",
    keywords: ["推演规划", "大型迁移", "跨层改造", "可审计方案", "figure it out", "bespoke playbook"],
  },
  {
    id: "create-verification-skill",
    slash: "/create-verification-skill",
    slotId: "build-test",
    titleZh: "创建项目验证技能",
    titleEn: "Create Verification Skill",
    shortDescZh: "为当前仓库生成模拟真实用户操作的自动化验证技能",
    shortDescEn: "Generate a project-local verification skill driving the real app.",
    whenToUseZh: "当仓库缺少脚本化端到端实测手段时，在 `.agents/skills/verify-<app>/` 生成专属启动、交互与取证技能。",
    whenToUseEn: "Use when a repo lacks a scripted real-surface verification harness.",
    keywords: ["创建验证技能", "自动化验证", "verify-", "create verification skill", "e2e skill"],
  },
  {
    id: "maintain-verification-skill",
    slash: "/maintain-verification-skill",
    slotId: "build-test",
    titleZh: "维护项目验证技能",
    titleEn: "Maintain Verification Skill",
    shortDescZh: "代码演进后巡检并同步更新项目验证技能与功能地图",
    shortDescEn: "Keep a project verification skill and feature map honest after changes.",
    whenToUseZh: "项目经历多次特性迭代后，并行核对最新源码并实跑一轮，使既有 `verify-*` 技能与当前行为保持同步。",
    whenToUseEn: "Use periodically after feature edits to eliminate verification drift.",
    keywords: ["维护验证技能", "巡检验证", "功能地图", "maintain verification skill", "audit verify"],
  },
  {
    id: "create-formal-verification-skill",
    slash: "/create-formal-verification-skill",
    slotId: "build-test",
    titleZh: "创建形式化验证技能",
    titleEn: "Create Formal Verification Skill",
    shortDescZh: "针对并发竞态、重试或状态机建立数学级不变量校验",
    shortDescEn: "Generate a formal verification skill for races, retries, or state machines.",
    whenToUseZh: "在并发控制、幂等重试、解析器等常规测试难以穷尽的高危逻辑上，引入模型检测或形式化证明确保核心不变量成立。",
    whenToUseEn: "Use for concurrency, retries, parsers, or critical state machines.",
    keywords: ["形式化验证", "并发竞态", "模型检测技能", "不变量证明", "create formal verification", "formal verify"],
  },
  {
    id: "maintain-formal-verification-skill",
    slash: "/maintain-formal-verification-skill",
    slotId: "build-test",
    titleZh: "维护形式化验证技能",
    titleEn: "Maintain Formal Verification Skill",
    shortDescZh: "受保护代码变更后同步形式化模型并重跑不变量证明",
    shortDescEn: "Re-sync a formal model or proof after verified code changes.",
    whenToUseZh: "合并或重构触及形式化验证覆盖的代码后，更新模型属性并重新校验，区分模型滞后与真实代码缺陷。",
    whenToUseEn: "Use after commits touch formally verified code to re-prove invariants.",
    keywords: ["维护形式化", "同步模型", "不变量 drift", "maintain formal verification"],
  },
  {
    id: "typescript-best-practices",
    slash: "/typescript-best-practices",
    slotId: "build-test",
    titleZh: "TypeScript 类型实践",
    titleEn: "TypeScript Best Practices",
    shortDescZh: "善用可辨识联合使非法状态不可表示，杜绝不安全类型断言",
    shortDescEn: "Use discriminated unions, boundary parsing, and zero unsafe casts in TS.",
    whenToUseZh: "编写或审查 `.ts` / `.tsx` 代码时启用，强化边界数据解析、语义类型品牌化与穷尽分支检查。",
    whenToUseEn: "Use whenever authoring or reviewing .ts/.tsx files for strict type discipline.",
    keywords: ["typescript", "ts 类型", "可辨识联合", "杜绝 as", "类型收窄", "tsx", "type safety"],
  },
  {
    id: "poteto-mode",
    slash: "/poteto-mode",
    slotId: "system-entry",
    titleZh: "严谨工程主模式",
    titleEn: "Poteto Mode",
    shortDescZh: "默认总控入口，自动匹配 Playbook 与工程原则",
    shortDescEn: "Default rigorous engineering entry mode matching playbooks and principles.",
    whenToUseZh: "非琐碎工程任务的默认总入口；若你已在左侧明确选定某条 Playbook，直接发送该 Playbook 比自动路由更精确。",
    whenToUseEn: "Use as the default engineering mode to auto-select playbooks and principles.",
    keywords: ["主模式", "严谨模式", "总控入口", "poteto mode", "poteto-mode"],
  },
  {
    id: "poteto-help",
    slash: "/poteto-help",
    slotId: "system-entry",
    titleZh: "选型与用法指南",
    titleEn: "Poteto Help",
    shortDescZh: "解答工具选型并给出推荐提示词，不直接执行任务",
    shortDescEn: "Recommend the right skill, playbook, or prompt without executing work.",
    whenToUseZh: "不确定当前场景适合哪个流程或技能时使用，仅返回选型建议与提示词示例，避免误耗大量运行额度。",
    whenToUseEn: "Use when unsure which skill, playbook, or slash command fits the task.",
    keywords: ["选型指南", "用法帮助", "怎么选工具", "poteto help", "poteto-help"],
  },
  {
    id: "setup-pstack",
    slash: "/setup-pstack",
    slotId: "system-entry",
    titleZh: "模型与环境配置",
    titleEn: "Setup pstack",
    shortDescZh: "配置子代理与 Swarm 各角色模型档位及验证环境",
    shortDescEn: "Configure per-role model tiers and verification environment for pstack.",
    whenToUseZh: "首次使用或需要调整各角色模型预算（写入 `~/.gemini/config/rules/pstack-models.md`）时运行。",
    whenToUseEn: "Use during initial setup or when updating role model budgets.",
    keywords: ["模型配置", "预算档位", "配置 pstack", "setup pstack", "configure models"],
  },
  {
    id: "quick-research",
    slash: "/quick-research",
    slotId: "playbook-linked",
    titleZh: "轻量联网速查",
    titleEn: "Quick Research",
    shortDescZh: "单命令沙漏多源并行速查并输出动态对比表",
    shortDescEn: "Run a fast parallel multi-source search and output a comparison table.",
    whenToUseZh: "工具、开源库或技术方案快速横向初筛：用 ops/quick.py（agy-moyu search）一次并发检索 Parallel/Exa/GitHub/HN/arXiv，RRF 共识排序、自动核验 Top-3 仓库并严控输出长度。",
    whenToUseEn: "Use for quick 1-minute library/tool comparisons directly in chat.",
    keywords: ["轻量速查", "单命令速查", "对比表", "quick research", "quick-research"],
    playbookLink: "quick-research",
  },
  {
    id: "topic-research",
    slash: "/topic-research",
    slotId: "playbook-linked",
    titleZh: "深度调研 · 第二钻：取证与成稿",
    titleEn: "Topic Research",
    shortDescZh: "单文档精读清洗、反证补查与高可读报告交付",
    shortDescEn: "Execute Diamond 2 evidence gathering, audits, and cited report.md.",
    whenToUseZh: "承接过检 outline.md（缺省自动先跑第一钻），经 gather/synthesize 双编排脚本交付带原文溯源的 report.md。",
    whenToUseEn: "Use after outline.md is validated to gather quotes and render report.md.",
    keywords: ["深度调研", "取证成稿", "第二钻", "report.md", "topic research", "topic-research"],
    playbookLink: "topic-research",
  },
  {
    id: "topic-research-plan",
    slash: "/topic-research-plan",
    slotId: "playbook-linked",
    titleZh: "深度调研 · 第一钻：探索与定纲",
    titleEn: "Topic Research Plan",
    shortDescZh: "自适应锚定、多视角轻探与三桶 Judge 定纲",
    shortDescEn: "Execute Diamond 1 exploration and judge merge into validated outline.md.",
    whenToUseZh: "深度调研开工前摸清领域版图或对细分算法做消歧锚定，经 explore_plan_workflow.py 产出过检动态大纲 outline.md。",
    whenToUseEn: "Use first on a survey topic to disambiguate scope and validate outline.md.",
    keywords: ["第一钻", "探索定纲", "outline.md", "调研大纲", "topic research plan", "topic-research-plan"],
    playbookLink: "topic-research",
  },
];

export const SLASH_CLOSE_CALLS: readonly CloseCallGroup[] = [
  {
    id: "understand-trio",
    title: "/how · /why · /teach",
    items: [
      {
        ref: "/how",
        targetKind: "skill",
        targetId: "how",
        diffZh: "剖析当前运行机制、调用链路与模块职责归属。",
        diffEn: "Explain current runtime flow, call chains, and module ownership.",
      },
      {
        ref: "/why",
        targetKind: "skill",
        targetId: "why",
        diffZh: "考证 Git 提交与 PR 历史，还原设计初衷与演进背景。",
        diffEn: "Trace git commit and PR history to recover design rationale.",
      },
      {
        ref: "/teach",
        targetKind: "skill",
        targetId: "teach",
        diffZh: "融汇运行机制与历史动机，结合图表系统化讲透全貌。",
        diffEn: "Blend /how and /why with diagrams for a complete walkthrough.",
      },
    ],
  },
  {
    id: "review-duo",
    title: "/interrogate · /blast-radius",
    items: [
      {
        ref: "/interrogate",
        targetKind: "skill",
        targetId: "interrogate",
        diffZh: "对抗式审查当前分支改动，只报告经运行证实的真实缺陷。",
        diffEn: "Adversarial branch review reporting only run-proven defects.",
      },
      {
        ref: "/blast-radius",
        targetKind: "skill",
        targetId: "blast-radius",
        diffZh: "追踪改动在 diff 之外波及的上下游调用方，并运行代码验证安全性。",
        diffEn: "Trace callers outside the diff and run code to prove safety.",
      },
    ],
  },
  {
    id: "parallel-trio",
    title: "/arena · /swarm · run_workflow",
    items: [
      {
        ref: "/arena",
        targetKind: "skill",
        targetId: "arena",
        diffZh: "多候选针对同一需求并行实现，经盲评择优并融合各方案长处。",
        diffEn: "Run parallel candidate solutions, blind-judge, and combine best parts.",
      },
      {
        ref: "/swarm",
        targetKind: "builtin",
        targetId: "swarm",
        diffZh: "按模块分片并行协作开发，或执行作者与独立验收员分离。",
        diffEn: "Split module slices across parallel workers or separate verifier.",
      },
      {
        ref: "run_workflow",
        targetKind: "builtin",
        targetId: "run_workflow",
        diffZh: "通过 Python 脚本编排大批量文件扫描与结构化结果汇总。",
        diffEn: "Orchestrate large batch scans and structured aggregation in Python.",
      },
    ],
  },
  {
    id: "catchup-trio",
    title: "/recall · /ketchup · session-pickup",
    items: [
      {
        ref: "/recall",
        targetKind: "skill",
        targetId: "recall",
        diffZh: "跨近期多个对话与 Git 分支，重建某一课题的完整进展。",
        diffEn: "Reconstruct progress across multiple past sessions and git branches.",
      },
      {
        ref: "/ketchup",
        targetKind: "skill",
        targetId: "ketchup",
        diffZh: "仅针对当前对话，同步上一条消息以来的变更与待决事项。",
        diffEn: "Catch up strictly on this chat since the previous message.",
      },
      {
        ref: "session-pickup",
        targetKind: "playbook",
        targetId: "session-pickup",
        diffZh: "接管未完成分支或前序会话轨迹，从断点处直接续跑而不返工。",
        diffEn: "Resume an unfinished branch or trail from the exact breakpoint.",
      },
    ],
  },
  {
    id: "prompt-trio",
    title: "/in-your-own-words · /sharpen · /reframe",
    items: [
      {
        ref: "/in-your-own-words",
        targetKind: "skill",
        targetId: "in-your-own-words",
        diffZh: "动工前先由 Agent 复述目标与问题本质，确保理解一致。",
        diffEn: "Restate goals and core problem before making edits.",
      },
      {
        ref: "/sharpen",
        targetKind: "skill",
        targetId: "sharpen",
        diffZh: "不直接执行任务，先将提示词打磨得更深入、边界更可验证。",
        diffEn: "Refine a prompt with deeper framing and verifiable exit criteria.",
      },
      {
        ref: "/reframe",
        targetKind: "skill",
        targetId: "reframe",
        diffZh: "引入领域专业术语与邻近学科成熟范式，精准重构需求表述。",
        diffEn: "Rewrite a request using precise domain and neighboring-field terms.",
      },
    ],
  },
  {
    id: "cleanup-trio",
    title: "/no-comments · /no-prose · /unslop",
    items: [
      {
        ref: "/no-comments",
        targetKind: "skill",
        targetId: "no-comments",
        diffZh: "剥离重复代码表象的冗余注释，标记需要重构的补丁逻辑。",
        diffEn: "Strip redundant code comments and flag workaround patches.",
      },
      {
        ref: "/no-prose",
        targetKind: "skill",
        targetId: "no-prose",
        diffZh: "审计 Agent 文档与技能规则，把可检查约束编码化并消融冗文。",
        diffEn: "Audit agent prose rules, encode checks, and ablate redundant text.",
      },
      {
        ref: "/unslop",
        targetKind: "skill",
        targetId: "unslop",
        diffZh: "剔除文档、PR 描述与回复中的 AI 套话和空泛铺垫。",
        diffEn: "Tighten prose by removing AI filler and boilerplate phrasing.",
      },
    ],
  },
  {
    id: "rules-duo",
    title: "/correct · /no-prose",
    items: [
      {
        ref: "/correct",
        targetKind: "skill",
        targetId: "correct",
        diffZh: "从高频重复失误出发，优先用架构、类型、Lint 或测试从结构上拦截。",
        diffEn: "Stop repeating mistakes via architecture, types, lints, then tests.",
      },
      {
        ref: "/no-prose",
        targetKind: "skill",
        targetId: "no-prose",
        diffZh: "自上而下审计现有 Agent 文档与技能，将可检查规则编码化并盲测消融删冗。",
        diffEn: "Audit agent prose rules, encode checks, and ablate redundant text.",
      },
    ],
  },
  {
    id: "verify-skills-duo",
    title: "/create-verification-skill · /maintain-verification-skill · /create-formal-verification-skill · /maintain-formal-verification-skill",
    items: [
      {
        ref: "/create-verification-skill",
        targetKind: "skill",
        targetId: "create-verification-skill",
        diffZh: "为缺少脚本化验收的仓库创建模拟真实用户的验证技能。",
        diffEn: "Create a scripted real-surface verification skill for this repo.",
      },
      {
        ref: "/maintain-verification-skill",
        targetKind: "skill",
        targetId: "maintain-verification-skill",
        diffZh: "代码演进后巡检并更新既有验证技能与功能地图。",
        diffEn: "Sync an existing verification skill and feature map after edits.",
      },
      {
        ref: "/create-formal-verification-skill",
        targetKind: "skill",
        targetId: "create-formal-verification-skill",
        diffZh: "针对并发竞态、重试或状态机建立数学级形式化校验。",
        diffEn: "Create a formal model/proof check for high-risk invariants.",
      },
      {
        ref: "/maintain-formal-verification-skill",
        targetKind: "skill",
        targetId: "maintain-formal-verification-skill",
        diffZh: "受保护代码变更后同步形式化模型与证明，区分漂移与真缺陷。",
        diffEn: "Update formal models/proofs after protected code changes.",
      },
    ],
  },
  {
    id: "auto-trio",
    title: "autonomous-run · autopilot-stack · autopilot-full",
    items: [
      {
        ref: "autonomous-run",
        targetKind: "playbook",
        targetId: "autonomous-run",
        diffZh: "围绕单一任务的退出断言持续迭代验证，达标即停。",
        diffEn: "Iterate a single task against falsifiable exit assertions until met.",
      },
      {
        ref: "autopilot-stack",
        targetKind: "playbook",
        targetId: "autopilot-stack",
        diffZh: "多 PR 并行开发并通过独立验收，停在待合入状态交由人工合并。",
        diffEn: "Deliver parallel stacked PRs through blind review for human merge.",
      },
      {
        ref: "autopilot-full",
        targetKind: "playbook",
        targetId: "autopilot-full",
        diffZh: "多 PR 全流程自主开发，经独立验收通过后自动合入主干。",
        diffEn: "Deliver parallel stacked PRs and auto-merge after blind verification.",
      },
    ],
  },
  {
    id: "research-brief-trio",
    title: "quick-research · question-graph · topic-research · html-brief",
    items: [
      {
        ref: "quick-research",
        targetKind: "skill",
        targetId: "quick-research",
        diffZh: "1 分钟并行速查，直接在聊天内给出带链接的对比表与选型建议。",
        diffEn: "1-minute parallel lookup delivering a comparison table in chat.",
      },
      {
        ref: "question-graph",
        targetKind: "playbook",
        targetId: "question-graph",
        diffZh: "Mermaid 问题图谱交互编排：Pele 可视化改图、长期知识库持久化与边缘节点 Pivot 展开。",
        diffEn: "Mermaid question graph with persistent notes and edge pivots.",
      },
      {
        ref: "topic-research",
        targetKind: "skill",
        targetId: "topic-research",
        diffZh: "双钻深度调研，单文档原文取证与独立审校后落盘 report.md。",
        diffEn: "Double-diamond deep survey producing audited cited report.md.",
      },
      {
        ref: "html-brief",
        targetKind: "playbook",
        targetId: "html-brief",
        diffZh: "将长 PRD、可行性或深度调研转化为零温差、人话正交裁决的单文件交互 HTML 简报。",
        diffEn: "Transform long PRDs or research into an interactive HTML brief.",
      },
    ],
  },
];

const PLAYBOOK_BY_SLUG: ReadonlyMap<string, SlashPlaybookEntry> = new Map(
  SLASH_PLAYBOOKS.map((pb) => [pb.slug, pb]),
);

const SKILL_BY_ID: ReadonlyMap<string, SlashSkillEntry> = new Map(
  SLASH_SKILLS.map((sk) => [sk.id, sk]),
);

const SLOT_BY_ID: ReadonlyMap<SkillSlotId, SkillSlotDef> = new Map(
  SKILL_SLOT_DEFINITIONS.map((def) => [def.id, def]),
);

export function getSlashPlaybookBySlug(slug: string): SlashPlaybookEntry | undefined {
  return PLAYBOOK_BY_SLUG.get(slug);
}

export function getSlashSkillById(skillId: string): SlashSkillEntry | undefined {
  return SKILL_BY_ID.get(skillId);
}

export function getSkillSlotDef(slotId: SkillSlotId): SkillSlotDef | undefined {
  return SLOT_BY_ID.get(slotId);
}

function inferCustomStageId(category: string): PlaybookStageId {
  switch (category.trim().toLowerCase()) {
    case 'understand': return 'understand';
    case 'design': return 'design';
    case 'debug': return 'debug';
    case 'build': return 'build';
    case 'verify': return 'verify';
    default: return 'autopilot';
  }
}

export function mergeLivePlaybooksWithCatalog(
  livePlaybooks?: readonly PlaybookSummary[],
): readonly SlashPlaybookEntry[] {
  if (!livePlaybooks || livePlaybooks.length === 0) {
    return SLASH_PLAYBOOKS;
  }
  const liveBySlug = new Map(livePlaybooks.map((pb) => [pb.name, pb]));
  const merged: SlashPlaybookEntry[] = SLASH_PLAYBOOKS.map((entry) => {
    const live = liveBySlug.get(entry.slug);
    if (!live) return entry;
    liveBySlug.delete(entry.slug);
    return {
      ...entry,
      titleZh: live.title || entry.titleZh,
      shortDescZh: live.summary || entry.shortDescZh,
      classification: live.classification,
      command: live.command || entry.command,
    };
  });

  for (const extra of liveBySlug.values()) {
    merged.push({
      slug: extra.name,
      stageId: inferCustomStageId(extra.category),
      titleZh: extra.title || extra.name,
      titleEn: extra.title || extra.name,
      shortDescZh: extra.summary || '',
      shortDescEn: extra.summary || '',
      classification: extra.classification,
      keywords: [extra.name, extra.title, extra.category, extra.summary].filter(Boolean),
      mermaid: '',
      nodeSkillMounts: {},
      builtinSkills: [],
      command: extra.command || `moyu playbook get ${extra.name}`,
      isCustom: true,
    });
  }
  return merged;
}

export function getPlaybookGroups(
  playbooks: readonly SlashPlaybookEntry[] = SLASH_PLAYBOOKS,
): readonly SlashPlaybookGroup[] {
  const byStage = new Map<PlaybookStageId, SlashPlaybookEntry[]>();
  const customList: SlashPlaybookEntry[] = [];
  for (const def of PLAYBOOK_STAGE_DEFINITIONS) {
    byStage.set(def.id, []);
  }
  for (const pb of playbooks) {
    if (pb.isCustom) {
      customList.push(pb);
      continue;
    }
    const bucket = byStage.get(pb.stageId);
    if (bucket) bucket.push(pb);
  }
  const groups: SlashPlaybookGroup[] = [];
  for (const def of PLAYBOOK_STAGE_DEFINITIONS) {
    const items = byStage.get(def.id) ?? [];
    if (items.length === 0) continue;
    groups.push({
      id: def.id,
      titleZh: def.titleZh,
      titleEn: def.titleEn,
      playbooks: items,
    });
  }
  if (customList.length > 0) {
    groups.push({
      id: 'custom',
      titleZh: '自定义',
      titleEn: 'Custom',
      playbooks: customList,
    });
  }
  return groups;
}

export function getSkillGroups(): readonly SlashSkillGroup[] {
  const bySlot = new Map<SkillSlotId, SlashSkillEntry[]>();
  for (const def of SKILL_SLOT_DEFINITIONS) {
    bySlot.set(def.id, []);
  }
  for (const skill of SLASH_SKILLS) {
    const bucket = bySlot.get(skill.slotId);
    if (bucket) bucket.push(skill);
  }
  return SKILL_SLOT_DEFINITIONS.map((def) => ({
    id: def.id,
    titleZh: def.titleZh,
    titleEn: def.titleEn,
    quiet: def.quiet,
    skills: bySlot.get(def.id) ?? [],
  }));
}

export function getCloseCallsForSkill(skillId: string): readonly CloseCallGroup[] {
  return SLASH_CLOSE_CALLS.filter((group) =>
    group.items.some((item) => item.targetKind === 'skill' && item.targetId === skillId),
  );
}

export function getPlaybooksForSkill(
  skillId: string,
  playbooks: readonly SlashPlaybookEntry[] = SLASH_PLAYBOOKS,
): readonly SlashPlaybookEntry[] {
  const results: SlashPlaybookEntry[] = [];
  for (const pb of playbooks) {
    const inMounts = Object.values(pb.nodeSkillMounts).some((list) => list.includes(skillId));
    const inBuiltin = pb.builtinSkills.includes(skillId);
    if (inMounts || inBuiltin) {
      results.push(pb);
    }
  }
  return results;
}

export function detectSlashTrigger(text: string, cursor: number): SlashTriggerState | null {
  const safeCursor = Math.max(0, Math.min(cursor, text.length));
  const before = text.slice(0, safeCursor);
  const match = /(?:^|\s)\/([^\s]*)$/.exec(before);
  if (!match) return null;
  const postSlashQuery = match[1] ?? '';
  const slashPos = safeCursor - postSlashQuery.length - 1;
  if (slashPos < 0 || text[slashPos] !== '/') return null;
  const preSlashText = text.slice(0, slashPos).replace(/@[a-zA-Z0-9_-]+/g, ' ').trim();
  return {
    start: slashPos,
    end: safeCursor,
    preSlashText,
    postSlashQuery,
  };
}

function isPureAscii(text: string): boolean {
  return /^[\x20-\x7e]+$/.test(text);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsTerm(haystack: string, needle: string): boolean {
  if (!needle) return false;
  if (isPureAscii(needle)) {
    const pattern = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(needle)}(?:$|[^a-z0-9])`, 'i');
    return pattern.test(haystack);
  }
  return haystack.includes(needle);
}

function scoreEntry(input: {
  readonly id: string;
  readonly titleZh: string;
  readonly titleEn: string;
  readonly shortDescZh: string;
  readonly shortDescEn: string;
  readonly keywords: readonly string[];
  readonly preSlashNorm: string;
  readonly postSlashNorm: string;
  readonly usageCount: number;
}): number {
  const { id, titleZh, titleEn, shortDescZh, shortDescEn, keywords, preSlashNorm, postSlashNorm, usageCount } = input;
  const idLower = id.toLowerCase();
  const idSpaced = idLower.replace(/-/g, ' ');
  const combinedNorm = [preSlashNorm, postSlashNorm].filter(Boolean).join(' ').trim();
  if (!combinedNorm) return 0;

  let score = 0;

  // 1. Direct active post-slash query matching (highest priority when user types `/foo`)
  if (postSlashNorm.length > 0) {
    if (idLower === postSlashNorm) {
      score += 140;
    } else if (idLower.startsWith(postSlashNorm)) {
      score += 95;
    } else if (idLower.includes(postSlashNorm) && (postSlashNorm.length >= 3 || !isPureAscii(postSlashNorm))) {
      score += 58;
    } else if (idSpaced.includes(postSlashNorm) && postSlashNorm.length >= 3) {
      score += 50;
    }
    if (titleZh.toLowerCase().includes(postSlashNorm)) score += 62;
    if (titleEn.toLowerCase().includes(postSlashNorm) && (postSlashNorm.length >= 3 || !isPureAscii(postSlashNorm))) {
      score += 52;
    }
    if (shortDescZh.toLowerCase().includes(postSlashNorm) && postSlashNorm.length >= 2) score += 30;
    if (isPureAscii(postSlashNorm) && containsTerm(shortDescEn.toLowerCase(), postSlashNorm)) score += 24;
  }

  // 2. Keyword & phrase matching against combined query (passive pre-slash + active post-slash)
  for (const rawKw of keywords) {
    const kw = rawKw.toLowerCase().trim();
    if (!kw) continue;
    const specificity = kw.length >= 5 ? 36 : kw.length >= 3 ? 28 : 20;
    if (postSlashNorm && (kw === postSlashNorm || containsTerm(postSlashNorm, kw))) {
      score += specificity + 14;
      continue;
    }
    if (preSlashNorm && containsTerm(preSlashNorm, kw)) {
      score += specificity;
    }
  }

  // 3. Direct slug / title presence in passive pre-slash text
  if (preSlashNorm.length > 0) {
    if (containsTerm(preSlashNorm, idLower) || (idSpaced !== idLower && containsTerm(preSlashNorm, idSpaced))) {
      score += 80;
    }
    if (titleZh.length >= 2 && preSlashNorm.includes(titleZh.toLowerCase())) {
      score += 48;
    }
    if (titleEn.length >= 4 && containsTerm(preSlashNorm, titleEn.toLowerCase())) {
      score += 40;
    }
    // Gentle CJK bigram overlap on short descriptions for natural-language recall
    if (!isPureAscii(preSlashNorm) && shortDescZh.length >= 2) {
      const descLower = shortDescZh.toLowerCase();
      let bigramHits = 0;
      const seen = new Set<string>();
      for (let i = 0; i < preSlashNorm.length - 1; i++) {
        const bg = preSlashNorm.slice(i, i + 2);
        if (/^[\u4e00-\u9fff]{2}$/.test(bg) && !seen.has(bg) && descLower.includes(bg)) {
          seen.add(bg);
          bigramHits += 1;
        }
      }
      if (bigramHits >= 2) {
        score += Math.min(28, bigramHits * 7);
      }
    }
  }

  // Never let usage count invent a match where score is 0.
  if (score <= 0) return 0;
  if (usageCount > 0) {
    score += Math.min(10, usageCount * 2);
  }
  return score;
}

export function matchSlashCatalog(input: {
  readonly preSlashText: string;
  readonly postSlashQuery: string;
  readonly playbooks?: readonly SlashPlaybookEntry[];
  readonly skills?: readonly SlashSkillEntry[];
  readonly usage?: Readonly<Record<string, number>>;
}): SlashMatchResult {
  const playbooks = input.playbooks ?? SLASH_PLAYBOOKS;
  const skills = input.skills ?? SLASH_SKILLS;
  const usage = input.usage ?? {};

  const preSlashNorm = input.preSlashText.replace(/@[a-zA-Z0-9_-]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  const postSlashNorm = input.postSlashQuery.replace(/^\/+/, '').trim().toLowerCase();
  const queryText = [preSlashNorm, postSlashNorm].filter(Boolean).join(' ').trim();

  if (!queryText) {
    return {
      hasQuery: false,
      queryText: '',
      topMatches: [],
      matchedPlaybookIds: new Set<string>(),
      matchedSkillIds: new Set<string>(),
      preferredMode: null,
    };
  }

  const hits: SlashMatchHit[] = [];
  const matchedPlaybookIds = new Set<string>();
  const matchedSkillIds = new Set<string>();
  const minScore = 24;

  for (const pb of playbooks) {
    const score = scoreEntry({
      id: pb.slug,
      titleZh: pb.titleZh,
      titleEn: pb.titleEn,
      shortDescZh: pb.shortDescZh,
      shortDescEn: pb.shortDescEn,
      keywords: pb.keywords,
      preSlashNorm,
      postSlashNorm,
      usageCount: usage[pb.slug.toLowerCase()] ?? 0,
    });
    if (score >= minScore) {
      matchedPlaybookIds.add(pb.slug);
      hits.push({
        kind: 'playbook',
        id: pb.slug,
        displayLabel: pb.slug,
        titleZh: pb.titleZh,
        titleEn: pb.titleEn,
        score,
      });
    }
  }

  for (const sk of skills) {
    const score = scoreEntry({
      id: sk.id,
      titleZh: sk.titleZh,
      titleEn: sk.titleEn,
      shortDescZh: sk.shortDescZh,
      shortDescEn: sk.shortDescEn,
      keywords: sk.keywords,
      preSlashNorm,
      postSlashNorm,
      usageCount: usage[sk.id.toLowerCase()] ?? 0,
    });
    if (score >= minScore) {
      matchedSkillIds.add(sk.id);
      hits.push({
        kind: 'skill',
        id: sk.id,
        displayLabel: `/${sk.id}`,
        titleZh: sk.titleZh,
        titleEn: sk.titleEn,
        score,
      });
    }
  }

  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.id.localeCompare(b.id);
  });

  // Deduplicate display collisions (e.g. quick-research in both Playbook & Skill) while keeping highest score first
  const topMatches: SlashMatchHit[] = [];
  const seenKey = new Set<string>();
  for (const hit of hits) {
    if (seenKey.has(hit.id)) continue;
    seenKey.add(hit.id);
    topMatches.push(hit);
    if (topMatches.length >= 3) break;
  }

  return {
    hasQuery: true,
    queryText,
    topMatches,
    matchedPlaybookIds,
    matchedSkillIds,
    preferredMode: topMatches[0]?.kind ?? null,
  };
}

function compactNodeLabel(rawLabel: string): string {
  const single = rawLabel.replace(/\s+/g, ' ').trim();
  return single.length > 26 ? `${single.slice(0, 25)}…` : single;
}

export function buildSlashCommandPreview(
  input:
    | {
        readonly mode: 'playbook';
        readonly playbook: SlashPlaybookEntry;
        readonly attachedSkills: readonly string[];
        readonly focusedNode: ParsedMermaidNode | null;
        readonly locale: 'zh' | 'en';
      }
    | {
        readonly mode: 'skill';
        readonly skill: SlashSkillEntry;
      },
): string {
  if (input.mode === 'skill') {
    return `/${input.skill.id}`;
  }
  const parts: string[] = [`/${input.playbook.slug}`];
  for (const skillId of input.attachedSkills) {
    const clean = skillId.replace(/^\/+/, '').trim();
    if (clean) parts.push(`/`.concat(clean));
  }
  let line = parts.join(' + ');
  if (input.focusedNode) {
    const label = compactNodeLabel(input.focusedNode.label);
    line += input.locale === 'en' ? ` · start at "${label}"` : ` · 从「${label}」切入`;
  }
  return line;
}

export function applySlashCommandToDraft(input: {
  readonly draft: string;
  readonly trigger: SlashTriggerState | null;
  readonly command: string;
}): { readonly nextDraft: string; readonly nextCursor: number } {
  const cleanCmd = input.command.trim();
  if (input.trigger) {
    const before = input.draft.slice(0, input.trigger.start);
    const after = input.draft.slice(input.trigger.end);
    const insertion = `${cleanCmd}${after.startsWith(' ') ? '' : ' '}`;
    const nextDraft = `${before}${insertion}${after}`;
    return {
      nextDraft,
      nextCursor: before.length + insertion.length,
    };
  }
  const base = input.draft;
  const sep = base.length === 0 || /\s$/.test(base) ? '' : ' ';
  const nextDraft = `${base}${sep}${cleanCmd} `;
  return {
    nextDraft,
    nextCursor: nextDraft.length,
  };
}

export function buildSlashDraftSpec(input: {
  readonly playbook: SlashPlaybookEntry;
  readonly detail?: PlaybookDetail | null;
  readonly attachedSkills?: readonly string[];
  readonly focusedNode?: ParsedMermaidNode | null;
  readonly graph?: ParsedMermaidGraph | null;
  readonly goalText?: string;
  readonly locale?: 'zh' | 'en';
}): { readonly title: string; readonly playbookName: string; readonly specMarkdown: string } {
  const locale = input.locale ?? 'zh';
  const pb = input.playbook;
  const titleBase = locale === 'en' ? pb.titleEn : pb.titleZh;
  const goal = (input.goalText ?? '').trim();
  const title = goal ? `${titleBase}：${goal}`.slice(0, 64) : `${titleBase} (${pb.slug})`;
  const attached = (input.attachedSkills ?? []).filter(Boolean);

  const lines: string[] = [];
  lines.push(locale === 'en' ? '## Goal' : '## 目标');
  lines.push(goal || (locale === 'en' ? pb.shortDescEn : pb.shortDescZh));
  lines.push('');

  lines.push('## Playbook');
  lines.push(`\`moyu playbook get ${pb.slug}\` — ${titleBase} (${pb.slug})`);
  lines.push('');

  if (attached.length > 0) {
    lines.push(locale === 'en' ? '## Mounted Skills' : '## 挂载技能');
    lines.push(attached.map((id) => `- \`/${id.replace(/^\/+/, '')}\``).join('\n'));
    lines.push('');
  }

  if (input.focusedNode) {
    lines.push(locale === 'en' ? '## Starting Step' : '## 切入步骤');
    lines.push(
      locale === 'en'
        ? `Start from node "${input.focusedNode.label}" (skip completed prior steps).`
        : `从节点「${input.focusedNode.label}」切入执行，前置已完成步骤标记跳过。`,
    );
    lines.push('');
  }

  const checklist = input.graph ? derivePlanChecklistFromGraph(input.graph) : [];
  if (checklist.length > 0) {
    lines.push('## Plan');
    let focusedIdx = -1;
    if (input.focusedNode) {
      const target = input.focusedNode.label.replace(/\s+/g, ' ').trim();
      focusedIdx = checklist.findIndex((item) => item === target || item.includes(target) || target.includes(item));
    }
    checklist.forEach((step, idx) => {
      const mark = focusedIdx > 0 && idx < focusedIdx ? '-' : ' ';
      lines.push(`- [${mark}] ${step}`);
    });
  }

  return {
    title,
    playbookName: pb.slug,
    specMarkdown: lines.join('\n').trim(),
  };
}
