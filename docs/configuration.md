# 配置与规则参考

本页保留版本 1 的 artifact、node/edge 与规则配置参考。任务 Ground Truth、Skill 看护、M01–M16 和 Stop 纠偏属于显式启用的 `version: 2` 能力，完整字段与默认值见 [Stop 审查](stop-task-review.md) 与本页的 v2 配置。

### 新项目模板与旧配置

当前新项目模板使用用户指定的配置：OpenSpec 的 proposal、design、tasks 阶段及入边审阅关闭，产物原始需求纠偏、动态需求基线、实现纠偏和 Skill 看护关闭。Stop 启用原文清单与完整逐项审查，M08、M12 关闭，其余 M 指标开启；需求框架及其检查开启。项目总开关开启，首次会话默认关闭。默认评审与各角色的显式模型在初始化时按当前宿主 RC 配置设置；默认评审、Stop Reviewer 各自超时及 Stop 总审查窗口为两小时，Stop 会话和流程各最多纠偏三次。

已有配置中省略字段的解释继续沿用旧缺省值。要切回基线模式，将 dynamicGroundTruth.enabled 和 artifactCorrection.groundTruthReviewEnabled 设为 true，将 artifactCorrection.originalRequirementsEnabled 和 stopCorrection.originalRequirementsBasis 设为 false。需要完整逐项 Stop 审查（A）时将 stopCorrection.deviationOnly 也设为 false。保留仅偏差审查则是 B2。按需要单独启用 artifactCorrection.stageMetricsEnabled。

Stop 指标开关使用 `stopCorrection.metrics.M01` 至 `M16` 的布尔值；省略指标设置时只开启 M08、M09、M12、M13、M15、M16，当前新项目模板则显式开启除 M08、M12 外的全部指标。`stopCorrection.families` 是上一层的族开关，设为 `false` 的族会关闭其全部成员指标。配置格式、生效时机、全关行为与完整 `.runtime-corrector/config.yaml` 示例见 [Stop 指标审查开关](stop-metric-switches.md)，各族含义见 [纠偏检查体系](correction-checklist.md)。其它写入规则和文档/Skill 总开关继续独立生效。

`stopCorrection.deviationOnly` 默认 `false`。开启后只提交有反证的 Stop 偏差，扫描完成且无偏差时以“未发现偏差”放行。

`stopCorrection.originalRequirementsBasis` 默认 `false`，开启后 Stop 在同一个审查会话中直接从需求原文生成清单，M08 继续使用 Skill 规则图。用户消息取自 `.runtime-correction/original-requirements/` 下按会话记录的日志（与 `artifactCorrection.originalRequirementsEnabled` 共用），宿主压缩上下文删掉的早期消息仍保留在清单来源中。

OpenClaw／MatrixAssistant 的项目与会话开关使用根级 `enabled` 和 `sessionDefaults.enabled`，两个字段缺省均为 `true`，版本 1/2 配置均可使用。前者整体关闭本项目 RC，后者只决定首次登记 Session 的初始选择；独立会话选择保存于本地 `.runtime-corrector/sessions.local.yaml`，应加入项目的 Git 忽略规则。UI 或 `/rc-session on|off|status` 使用同一控制逻辑。完整示例、优先级及生效时机见 [项目与 Session 开关](session-control.md)。

`/rc-project init` 从插件的 `.runtime-corrector-default` 创建项目配置，保留模板中的开关和预算，将 `reviewers.defaults.model` 及模板内各角色的显式 `model` 改为当前宿主 RC 的 `reviewerModel`；缺少该模型时提示先执行 `/rc-setup`，不沿用模板来源环境中的模型，也不覆盖已有目录。`/rc-project on|off|status` 和 `/rc-session-default on|off|status` 分别控制这两个字段。既有配置省略字段时按 `true` 解释的兼容语义不变；这些开关不改动具体纠偏功能的参数。

### Agent 单次输出上限

版本 1/2 的 `.runtime-corrector/config.yaml` 均支持根级 `maxOutputTokens`，默认 `32768`（32K），用于所有 RC agent，包括抽取、裁决、Skill/产物/实现评审、停止分类、Stop 单项/分组审查、基线刷新以及受监督执行的私有 worker。版本 2 评审可按默认值或角色单独覆盖：

```yaml
maxOutputTokens: 32768
reviewers:
  defaults:
    maxOutputTokens: 32768
  stopReviewer:
    maxOutputTokens: 65536
```

评审优先级为 `reviewers.<role>.maxOutputTokens` > `reviewers.defaults.maxOutputTokens` > 根级 `maxOutputTokens` > `32768`。受监督执行 worker 使用根级值。值必须是正安全整数；省略配置也会应用 32K。格式修复与续问沿用当前角色设置。

这是每次模型响应的输出上限，与上下文窗口、累计 token 预算和超时时间分别配置。OpenClaw/MatrixAssistant 在私有调用的模型参数副本中传入 `maxTokens`，不会改写宿主模型目录；CLI 子进程通过 [`CLAUDE_CODE_MAX_OUTPUT_TOKENS`](https://code.claude.com/docs/en/env-vars) 接收该值（自定义 CLI 包装器须支持或转译这一环境变量）。模型和宿主自身的能力上限仍然有效。

`patterns` 与 `pathTemplates` 可以直接声明源码产物。读取层将 `.ets`、`.ts`、`.tsx`、
`.js` 等源码以及 `.json5` 视为 UTF-8 `text`，所以 HarmonyOS ArkTS 的 Write/Edit 能与
文档产物走同一条 PostToolUse 纠偏链。构建、测试和设备结果仍须由独立证据提供。

### Reviewer 思考强度

版本 2 的 `reviewers.defaults.effort` 与 `reviewers.<role>.effort` 接受 `off`、`low`、`medium`、`high`、`xhigh`、`max`。角色设置优先于 defaults，未配置时默认为 `low`。

```yaml
reviewers:
  defaults:
    model: custom/deepseek-v4-flash
    effort: "off"
  stopReviewer:
    effort: high
```

OpenClaw/MatrixAssistant 将 `off` 原样作为私有调用的 `thinkLevel`，适用于基线、停止分类、逐项/分组审查及其他 reviewer。GLM 的额外 effort 提示在 `off` 时不再添加；具体思考开关由宿主及所选模型负责。`off` 不关闭审查，不改变工具、证据校验、单次输出上限或截止时间，也不修改主会话的思考设置。

本机目标 OpenClaw 的 DeepSeek V4 `openai-completions` 原生兼容路径在 `off` 时发送 `thinking: { type: "disabled" }`，移除 `reasoning_effort`。自定义代理、其他 API 格式及必须思考的模型仍取决于其宿主适配，不能仅由 RC 配置保证零思考。CLI 后端沿用原有 `--effort` 传参，是否接受 `off` 由对应 CLI 决定。参见 [OpenClaw 思考档位](https://docs.openclaw.ai/tools/thinking)与 [DeepSeek 思考模式](https://api-docs.deepseek.com/guides/thinking_mode/)。

### 高频源码写入：checkpoint-review 拓扑

实现型 Agent 会在一个里程碑内连续 Edit 多个源码和测试文件。如果每次 Edit 都启用隔离
语义审阅，延迟会随写入次数线性累积。推荐把源码/测试 Artifact 保持启用但关闭节点
`review`，让每次 Write/Edit 只完成产物匹配和确定性规则；再建立一个 checkpoint Artifact，
通过 `relatedPatterns` 与启用的入边收集本轮源码、测试和 Ground Truth，并只在 checkpoint
写入时执行一次完整语义审阅。

checkpoint 必须同时配置 `file-digest-manifest`。这样聚合审阅之前会重算当前快照文件
SHA-256；任一摘要陈旧、重复、缺失或未被当前 bundle 收集，都会先确定性失败。这个拓扑
降低日常编辑延迟，但不会把源码存在、语义审阅或旧测试结果当成当前构建/设备证据。

推荐使用项目内简单模式：所有客户可修改内容都放在 `.runtime-corrector/`，修改后下一次匹配写入或手动检查立即生效。

## 初始化后的目录

```text
.runtime-corrector/
├── README.md
├── config.yaml
├── example.rules.yaml
└── example.reviewer.md
```

`/runtime-corrector:init` 生成结构完整但默认关闭的通用模板。最小配置见 [快速开始](tutorial.md)。

## 配置来源与优先级

| 优先级 | 来源 | 用途 |
|---|---|---|
| 1 | 程序化调用传入的 `config` | 测试或进程内集成 |
| 2 | `.runtime-corrector/config.yaml` | 推荐的项目自有简单模式 |
| 3 | `.runtime-corrector.json` | 旧版高级兼容模式 |
| 4 | `config/runtime.yaml` | 未初始化项目的空 artifact 默认值与通用运行基线 |

只要 `.runtime-corrector/config.yaml` 存在，就不会同时加载 `.runtime-corrector.json`。

所有来源在合并各自兼容默认值后，都交给同一个策略编译器，并只生成一次扁平
RuntimePlan。项目 YAML 加载层只负责读取和受控 YAML 解析；随后由
`project-config.schema.json` 校验结构。artifact matcher、Workflow 图、correlation、Stage
选择及 rules/review 路径策略均由统一编译器生成，运行时不会根据配置来源再次解释这些字段。

### Reviewer 可执行程序（v1 / v2 共用）

Reviewer 会话协议由安装产物决定，不由配置或 executable 名称决定。仓库默认
`plugin-target.json` 为 `codeagent`；`npm run build:plugins` 会生成两个互斥安装产物。
源码根目录没有自动发现 manifest，不能直接安装。项目配置只覆盖可执行程序：

```yaml
reviewerRuntime:
  executable: 'C:/Program Files/CodeAgentCLI/bin/codeagentcli.exe'
  argsPrefix: []
```

`executable` 必填，`argsPrefix` 默认 `[]`。该对象同时用于 v1 和 v2。旧版
`reviewerRuntime.sessionDialect` 字段已删除，出现时会明确报迁移错误。旧环境变量
`RUNTIME_CORRECTOR_AGENT_SESSION_DIALECT` 已失效：运行时会忽略它并在启动 reviewer
子进程前将其清除。launch plan 固定为冻结的 `{ executable, argsPrefix }`。

启动程序优先级：

| 优先级 | 来源 | 参数前缀 |
|---|---|---|
| 1 | `RUNTIME_CORRECTOR_AGENT_EXECUTABLE` | `[]`，不继承配置 wrapper |
| 2 | 显式 `reviewerRuntime` | 自身的 `argsPrefix` |
| 3 | 当前宿主专用环境变量 | `[]` |
| 4 | 当前宿主已知原生安装路径 | `[]` |
| 5 | 当前宿主 PATH 命令 | `[]` |

没有 `reviewerRuntime` 和新环境变量时，旧配置行为不变。已声明的对象必须通过校验，
不能用环境覆盖掩盖 `null`、缺少 executable、空白字符串、错误类型、未知字段或 NUL
字符。新环境变量设置为空也会报错；取消覆盖请删除该变量。选中的程序无法启动时会
报告错误，不会再尝试更低优先级的程序。

Claude 专用变量为 `RUNTIME_CORRECTOR_CLAUDE_EXECUTABLE`、`CLAUDE_CODE_EXECUTABLE`；
CodeAgent 专用变量为 `RUNTIME_CORRECTOR_CODEAGENT_EXECUTABLE`。Windows 已知原生路径
分别包括 npm Claude Code 的 `bin/claude.exe` 和
`%ProgramFiles%/CodeAgentCLI/bin/codeagentcli.exe`，最后回退到各自 PATH 命令。

不含路径分隔符的 executable 按 PATH 查找；绝对路径直接使用；配置中的相对路径
（例如 `./tools/codeagent`）在加载时固定到该配置所属的项目根，随后不受 reviewer
会话 cwd 影响。程序化配置和旧 JSON 使用调用时传入的项目根。直接调用编译接口时，
相对 executable 需要显式 `projectRoot`。新环境变量只接受 PATH 命令或绝对路径。

参数按字面 argv 传递，不执行 shell 展开，不把字符串拆成命令行。`argsPrefix` 的
脚本入口应使用绝对路径；例如 Windows 上通过 Node 启动已知入口：

```yaml
reviewerRuntime:
  executable: 'C:/Program Files/nodejs/node.exe'
  argsPrefix:
    - 'C:/Tools/CodeAgent/entry.js'
```

入口路径须替换为实际安装路径。Windows 支持原生可执行文件和这种显式 Node 入口；
`.cmd`、`.bat`、`.ps1` shell shim 会给出诊断，不会自动启用 shell。启动配置在创建
reviewer handle 时固定，首次请求、修复和后续请求都沿用同一组启动参数。

两种产物 fresh 都不传会话参数。Claude 恢复使用 `--resume <id>`；CodeAgent 恢复使用
`--sessions <id>`。恢复并 fork 时追加 `--fork-session`，一次性恢复追加
`--no-session-persistence`。CodeAgent fresh 由宿主创建可持久化会话并从 JSON envelope
取得 `session_id`；缺失 ID、resume 返回不同 ID，或 fork 未返回新 ID均为协议失败。
CodeAgent 启动前拒绝 `--session-id`、`--resume`、`--continue`。公共参数保持不变，
包括准确拼写的 `--max-budget-usd`。

所有宿主的 semantic/v2 reviewer 默认超时统一为 20 分钟，范围为 1000～86400000 毫秒，最大 24 小时。项目显式
timeout 继续覆盖默认值。CodeAgent independent reviewer 可使用 Anthropic 环境变量
形态连接兼容网关：

```yaml
reviewerRuntime:
  executable: 'C:/Program Files/CodeAgentCLI/bin/codeagentcli.exe'
  argsPrefix: []

limits:
  semanticReviewTimeoutMs: 900000

reviewers:
  defaults:
    session: independent
    timeoutMs: 900000
    provider:
      baseUrl: https://your-gateway.example
      apiKeyEnv: CODEAGENT_REVIEWER_API_KEY
      model: glm-5.3
```

嵌套项目中，v1 语义审阅使用命中产物的配置；v2 审阅使用其 runtime 所属项目的配置。
这两者可能不同，不能用父会话的 cwd 或另一份配置替换。CLI 的会话、JSON 输出和工具
限制协议仍须由所选程序支持；仅替换 executable 不代表完成了该程序的全部兼容验证。

## 全局规范与项目 criteria

每个 stage 的完整地图由两层合并，不存在只藏在实现中的第三层客户规则：

- 插件通用规范：说明 Stage 注册、修改边界、规则语法和 Patch 能力；
- 项目 criteria：`config.yaml`、`*.rules.yaml`、Schema 和 `*.reviewer.md`，由用户或团队直接修改。

使用 `/runtime-corrector:spec <stage>` 可查看合并后的实际地图。`explain` 适合快速看“用了
哪些来源”，`spec` 适合编写产物或排查重复失败时看“完整内容”。

所有业务 Stage 都使用通用 Stage 规范，并完整合并项目 artifact、rules、Schema 和 reviewer。
Stage 同样支持 `stages`、`stage <name> on|off`、`explain`、`spec` 和失败时的规范留痕。

## `config.yaml`

该文件在进入语义编译前，会先按照插件内
`config/schemas/project-config.schema.json` 校验字段结构。Schema 只负责类型、
必填项和枚举；相对路径安全、Stage 引用、Workflow 节点和 DAG 环检测仍由策略
编译器负责。

配置版本仍是 `version: 1`。新增 stage 不要求新增 JavaScript 分支：在 `artifacts[]`
声明路径、格式和开关，在 `*.rules.yaml` 声明确定性检查，在 `*.reviewer.md` 声明复杂
语义标准；JSON 产物的字段结构放在项目 `schemas/*.schema.json`，再由 `json-schema`
规则引用。

### 完整结构

```yaml
version: 1

enabledStages:
  - example-document

groundTruth:
  - id: user-request
    type: user-confirmed-requirement
    version: request-001
    authority: user
    required: true
    patterns:
      - prompt/user-request.md

artifacts:
  - name: example-document
    stage: example-document
    type: example-document
    format: markdown
    editable: true
    patterns:
      - docs/example-document.md
    relatedPatterns: []
    relatedRoot: project
    groundTruth: [user-request]
    rules:
      enabled: true
      file: example.rules.yaml
    review:
      enabled: true
      criteria: example.reviewer.md

ignorePatterns:
  - "**/.runtime-correction/**"

output:
  persist: true
  mode: centralized
  directory: .runtime-correction

limits:
  maxRelatedFiles: 20
  maxFeedbackChars: 12000
  maxReviewerChars: 6000
  semanticReviewTimeoutMs: 1200000
```

### 顶层字段

| 字段 | 必需 | 说明 |
|---|---:|---|
| `version` | 是 | 当前固定为 `1` |
| `enabledStages` | 否 | 启用的 stage；省略表示全部已安装 stage；`[]` 表示全部关闭 |
| `artifacts` | 是 | 至少一个 artifact 声明 |
| `groundTruth` | 否 | 命名、版本化的只读依据来源；由 Artifact 显式引用 |
| `workflow` | 否 | 直接入边一致性检查；省略、`null` 或 `edges: []` 表示关闭 |
| `ignorePatterns` | 否 | 不参与匹配的 glob |
| `output` | 否 | 诊断持久化配置；未声明字段继承插件默认值 |
| `limits` | 否 | 文件收集和上下文长度限制；未声明字段继承默认值 |

`enabledStages` 只能包含 `artifacts[].stage` 中已安装的唯一值。未知或重复 stage 会报错。

### Artifact 字段

| 字段 | 必需 | 默认值 | 说明 |
|---|---:|---|---|
| `name` | 条件必需 | `type` | artifact 唯一可读名称；`name` 与 `type` 至少提供一个 |
| `stage` | 否 | `name` | 阶段标识；小写字母开头，只含小写字母、数字、连字符，最多 64 字符 |
| `type` | 否 | `name` | 传给诊断器的 artifact 类型 |
| `format` | 否 | `markdown` | `markdown`、`json`、`text` 或 `auto` |
| `editable` | 否 | `true` | `false` 表示可检查、可产生 Finding，但不能生成或应用候选编辑 |
| `outputKey` | 否 | 根据触发文件生成 | 固定该 artifact 在 `runs/` 与 `latest/` 下的目录名；多文件 bundle 可用它让所有成员共享同一结果目录 |
| `patterns` | 条件必须 | — | 相对项目根目录的非空 glob 列表；与 `pathTemplates` 二选一 |
| `pathTemplates` | 条件必须 | — | 可提取占位符的路径模板列表；与 `patterns` 二选一 |
| `relatedPatterns` | 否 | `[]` | 关联文件 glob |
| `relatedRoot` | 否 | `artifact-directory` | `artifact-directory` 或 `project` |
| `groundTruth` | 否 | `[]` | 引用顶层 `groundTruth[].id`；文件只读并进入输入摘要与语义审阅 |
| `rules` | 否 | 关闭 | 硬规则开关与文件；使用 `{ enabled, file }` |
| `review` | 否 | 关闭 | 节点语义审查开关与附加标准；使用 `{ enabled, criteria }` |

`rules.file`、`review.criteria` 和规则引用的 Schema 必须使用策略目录内的相对路径，不能通过 `..` 或绝对路径逃出 `.runtime-corrector/`。

Ground Truth 的 `id` 必须唯一；`patterns` 相对于项目根目录。`required: true` 的来源缺失时，检查结果为 `GROUND_TRUTH_UNRESOLVED`，不能据此判定目标产物通过或偏离。Corrector 记录声明版本、授权来源、实际文件和摘要，但不会按文件修改时间自行解决来源冲突。

组件拥有的 PRD、manifest、handoff 等文件可设为 `editable: false`。语义 Reviewer
仍能把 Finding 指向这些目标，但本轮可编辑白名单为空；修复必须回到组件公开的
feedback/revision 流程。

`rules` 与 `review` 省略时对应能力关闭。配置后必须显式写 `enabled: true` 或
`enabled: false`；`null`、空字符串和旧版路径简写均会明确报错。关闭时可以保留
`file` 或 `criteria`，方便只切换一个布尔值后恢复：

```yaml
rules:
  enabled: false
  file: selection.rules.yaml
review:
  enabled: true
  criteria: selection.reviewer.md
```

- `rules.enabled: false`：不加载、不执行该节点的确定性规则；
- `review.enabled: false`：不执行该节点的 Stage 语义审查；
- `review.enabled: true` 且省略 `criteria`：只执行插件通用语义审阅基线；
- `enabled: true` 且配置的 `criteria` 文件为空：明确报错；使用 `enabled: false` 关闭。

仅当文档明确要求复制一份已声明的原始材料时，可设置 `review.copyFrom: <Ground Truth 来源 ID>`。该 ID 必须已列在当前 artifact 的 `groundTruth` 中，并且只能解析到一个可读源文件。`review.enabled: true` 时，生产文档检查会比较当前目标和该来源，返回 `DOCUMENT-COPY-MISMATCH` 及 JSON 转义后的当前行、来源行或 EOF 后缀；即使模型复审通过，仍有字符差异也不能通过。正文、缩进、行内空格、围栏代码块及所有换行严格保留，仅容许围栏代码块外的行尾空格/制表符不同。比较不改写文件，来源缺失时返回 pending。

该选项默认不启用，普通方案文档无需与需求原文相同。`rules.enabled: false` 同时关闭该节点的默认 Markdown 标题和锚点规则；显式启用的复制内容检查独立于这些风格规则。

### Glob 语义

- `*`：匹配单个路径段内任意字符；
- `?`：匹配单个路径段内一个字符；
- `**`：跨目录匹配；
- `**/`：允许零个或多个目录。

路径统一按 `/` 比较，Windows 路径也可使用上述 pattern。

### 路径模板与实例关联

同一项目保留多个 change 时，使用路径模板而不是宽泛 glob：

```yaml
artifacts:
  - name: requirements-report
    pathTemplates:
      - "spec/{YYYY-MM-DD}-需求分析报告-{changeName}.md"
  - name: code-understanding
    pathTemplates:
      - "spec/{YYYY-MM-DD}-代码理解报告-{changeName}.md"

workflow:
  correlation:
    keys: [changeName]
  edges:
    - from: requirements-report
      to: code-understanding
      review:
        enabled: true
```

占位符名称以字母开头，只能包含字母、数字、下划线和连字符。模板不允许使用 `*`、`?`，
也不允许重复或未闭合占位符。占位符匹配一个非空路径段。

`correlation.keys` 非空、唯一并保持声明顺序。参与 workflow 边的每个 artifact 模板都必须
包含全部 key。未声明为 correlation key 的占位符只负责匹配，因此相同 `changeName` 可以跨
日期连接。key 比较大小写不敏感，诊断元数据保留触发路径中的原始值。

Write/Edit 的触发文件是本轮唯一目标。上游和 artifact-owned 的相关文件只收集相同实例；
`src/**/*`、`workflow.yaml` 等不属于任何 artifact 的文件仍可作为项目级只读证据。只有其他
实例的上游存在时，当前边仍为 `WORKFLOW-EDGE-SOURCE-MISSING / pending`。未配置 correlation
时继续使用 legacy bundle 行为，不做实例隔离。

### YAML 子集

为保持零第三方依赖，简单模式解析受控 YAML 子集：

- 两个空格缩进，禁止 Tab；
- 支持对象、列表、字符串、数字、布尔值、`null` 和简单行内列表；
- 支持 `#` 开头的整行注释；
- 键名使用字母开头，只含字母、数字、下划线和连字符；
- 不支持锚点、合并键、标签和多行 scalar。

## 阶段开关

推荐通过 Claude 命令修改：

```text
/runtime-corrector:stages
/runtime-corrector:stages planning off
/runtime-corrector:stages planning on
```

也可直接编辑：

```yaml
enabledStages:
  - selection
  - prd-contract
```

关闭 stage 不删除 artifact、rules、reviewer 或历史诊断。

## 注册自定义 Stage

在 `artifacts[]` 中首次声明一个新的 `stage` 值即完成注册；是否启用由 `enabledStages` 独立决定。推荐先注册为关闭状态，依次运行 `stages`、`explain <stage>` 和 `spec <stage>` 核对实际执行源，再通过 `stage <stage> on` 启用。

自定义 Stage 可在项目中注册；最小结构与检查步骤见 [快速开始](tutorial.md)，完整接口见 [接口参考](interfaces.md)。

混合格式 Bundle 应优先使用带 `artifact` 参数的目标型规则，例如 `json-schema` 和 `graph-invariants`。`require-heading`、`require-checklist` 和 `require-text` 只检查本次触发文件，`forbid-text` 则会扫描已收集文件；这些无 artifact 定向能力的规则不应直接同时套用到 Markdown 与 JSON pattern。跨格式、跨文件的业务一致性由 reviewer 核对。

## Workflow 入边一致性检查

Workflow 图是可选能力，仍使用 `version: 1`。`artifacts[].name` 就是节点 ID，不需要重复声明 nodes：

```yaml
workflow:
  correlation:
    keys: [changeName]
  edges:
    - from: requirements
      to: planning
      review:
        enabled: true
        criteria: requirements-to-planning.reviewer.md
```

写入 `planning` 节点时，插件执行已启用的节点检查，并把所有
`review.enabled: true` 的直接入边合并到同一次 Agent 审阅。每条启用边都检查目标
是否违背、遗漏或无依据扩张上游的意图、范围、约束、决策和可追溯标识。
`criteria` 可省略，此时只执行内置边基线；关闭边审查必须显式设置
`review.enabled: false`。

- 边只能引用当前 `artifacts[]` 中的 name，不能重复、自连或形成环；
- `from` 可以显式连接任意前序节点，但不会自动遍历祖先或触发下游；
- 前序 stage 关闭后仍可作为只读事实源，目标 stage 关闭后不触发检查；
- Source 收集继续服从 `ignorePatterns`，并排除 `.runtime-corrector/` 策略目录和 legacy 配置文件；
- 完全找不到前序产物时状态为 `pending`，其余节点和入边仍继续检查；
- 上游文件只读，诊断修正路径和候选 Patch 只能指向当前目标节点；
- 边必须显式配置 `review.enabled`；空值和旧版 `reviewer` 字段会报错；
- 节点 review 与所有入边 review 都关闭时，PostToolUse 不创建隔离审查 session；
- 首版 Edge 只做 Agent 语义一致性检查，不支持 Edge rules、级联、优先级或执行模式。

`correlation` 不改变 DAG 结构，只定义如何从触发路径选择同一实例。调用者负责在写入前决定
继续哪个旧 change 或创建哪个新 key；插件不推断历史继承、不按 mtime 选文件、不保存 active
key，也不自动批量处理全部实例。

省略 `workflow`、配置 `workflow: null` 或使用 `edges: []` 时，行为与没有 Workflow 配置完全一致。内置 init 模板不会默认增加边。

## `*.rules.yaml`

### 通用结构

```yaml
version: 1

rules:
  - id: REQUIRE-OVERVIEW
    type: require-heading
    heading: 目标与范围
    aliases:
      - 产品概述
    severity: error
    suggestion: 补充应用目标和范围边界。
    enabled: true
```

通用字段：

| 字段 | 必需 | 说明 |
|---|---:|---|
| `id` | 是 | 文件内唯一、稳定的诊断 ID |
| `type` | 是 | 规则类型 |
| `severity` | 否 | `error`、`warning` 或 `info`，默认 `error` |
| `message` | 否 | 自定义诊断消息 |
| `suggestion` | 否 | 自定义修正建议 |
| `enabled` | 否 | 设为 `false` 时只关闭这一条规则 |

### 支持的规则类型

| 类型 | 关键字段 | 作用 |
|---|---|---|
| `require-heading` | `heading`, `aliases`, `level`, `template`, `emptyRuleId` | 要求 Markdown 章节，可生成确定性补章 Patch |
| `require-checklist` | `under`, `aliases`, `minimum`, `template`, `emptyRuleId` | 要求章节及最少 checklist 数量 |
| `require-text` | `values`, `caseSensitive` | 至少出现一个指定文本 |
| `forbid-text` | `values`, `caseSensitive` | 禁止指定文本 |
| `require-artifacts` | `artifacts`, `pendingUntilComplete` | 声明 bundle 必需文件 |
| `json-schema` | `artifact`, `schema` | 用项目内 Schema 校验 JSON |
| `file-digest-manifest` | `artifact`, `entriesPointer`, `pathField`, `digestField` | 重算当前快照文件 SHA-256，拒绝陈旧或缺失的证据引用 |
| `graph-invariants` | artifact、节点/边字段映射与约束 | 校验重复节点/边、节点引用、端点类型和有向环 |
| `markdown-records` | artifact、记录标题、字段与上游 ID 来源 | 校验 Markdown 重复记录的字段和上游覆盖 |

`emptyRuleId` 仅用于已有章节为空时的诊断 ID；省略时分别使用
`<规则 ID>-EMPTY` 或 `<规则 ID>-SECTION-EMPTY`。通常无需配置，只有需要保持既有诊断
ID 兼容时才声明。

### `require-artifacts`

```yaml
- id: SELECTION-REQUIRED-ARTIFACTS
  type: require-artifacts
  artifacts:
    - ir.md
    - PilotPlan.md
    - relations.json
    - granularity-choice.json
    - kit-map.md
  pendingUntilComplete: true
  severity: error
```

`pendingUntilComplete: true` 会把缺文件诊断降为流程中的 `pending`，而不是最终 `failed`。
`artifacts` 中只写文件名时按 basename 匹配；包含 `/` 或 `\` 时按项目相对路径
精确匹配。这可区分位于不同目录、但都叫 `manifest.json` 的协议文件。

### `graph-invariants`

```yaml
- id: PLANNING-RELATION-GRAPH
  type: graph-invariants
  artifact: relations.json
  caseSensitiveIds: false
  nodes:
    pointer: /nodes
    idField: id
    typeField: type
    typeRules:
      - id: RELATION-NODE-TYPE
        idPattern: "^SR-"
        expectedType: sr
      - id: RELATION-NODE-TYPE
        idPattern: "^M"
        expectedType: milestone
  edges:
    pointer: /edges
    fromField: from
    toField: to
    typeField: type
    endpointRules:
      - id: CONTAINS-DIRECTION
        edgeType: contains
        fromType: milestone
        toType: sr
      - id: REQUIRES-DIRECTION
        edgeType: requires
        fromType: sr
        toType: sr
        allowSelf: false
    acyclic:
      - id: REQUIRES-CYCLE
        types: [requires]
  severity: error
```

这个规则不认识 Planning、milestone 或 SR；它只按 YAML 中的字段映射和图约束工作。
节点字段是否存在、字符串格式、枚举、非空等格式规则仍由相邻的 `json-schema`
规则负责。这样新增同类 stage 时，只需提供 JSON Schema 和图约束配置，无需新增
JavaScript validator。

### `markdown-records`

`markdown-records` 校验由重复标题章节组成的 Markdown，例如逐需求决策、变更记录
或逐接口说明。标题正则的第一个捕获组是记录 ID：

```yaml
- id: RELEASE-RECORDS
  type: markdown-records
  artifact: release.md
  recordLabel: change
  bareFields:
    - id: STATUS
      labels: [Status]
  records:
    headingPattern: '^##\s+(C[-_\s]*\d+)\b'
    idPattern: '^C[-_\s]*(\d+)$'
    idReplacement: 'C-$1'
    expected:
      - artifact: catalog.json
        pointer: /items
        idField: key
        where:
          field: kind
          equals: change
    fields:
      - id: OWNER
        labels: [Owner]
```

`expected` 可以从 JSON Pointer 指向的数组读取 ID，也可以用 `pattern` 从文本产物
提取第一个捕获组。`bareFields` 要求文档级字段使用裸行；如果只是误加了列表或标题
前缀，规则会生成确定性候选 Patch。JSON 来源的字段结构仍应由 `json-schema` 负责。

## JSON Schema

`json-schema` 规则引用项目内 JSON 文件：

```yaml
- id: PLANNING-RELATIONS-SCHEMA
  type: json-schema
  artifact: relations.json
  schema: schemas/relations.schema.json
  severity: error
```

当前支持：

- 元数据：`$schema`、`$id`、`title`、`description`、`default`、`examples`
- 结构：`type`、`required`、`properties`、`items`、`additionalProperties`
- 取值：`const`、`enum`、`pattern`
- 下限：`minLength`、`minimum`、`minItems`
- 数组：`uniqueItems`

不支持的关键字会在策略加载时报告准确 JSON Pointer，不会静默忽略。

## `*.reviewer.md`

Reviewer 是项目自有的自然语言语义标准。PostToolUse 自动检查会在一次性隔离 fork 中执行它；手动 `check` 则把它作为待执行任务返回给调用方。建议固定包含：

```markdown
# Selection Agent 审阅标准

## 必须检查
1. 每个 SR 是否有上游证据。
2. Kit 是否为满足该 SR 的最小集合。

## 不要检查
1. 不建议本期范围外功能。

## 输出约束
- 每个问题引用具体 SR 和原文证据。
- 无法确认时标记“待人工确认”。
```

- `review.enabled: false`：关闭该节点的语义审查；
- `review.enabled: true` 且不配置 `criteria`：只执行插件通用语义审阅基线；
- `review.enabled: true` 且配置 `criteria`：执行插件通用基线和项目附加标准；
- review 已启用而 criteria 文件为空：明确报错，不把空文件解释为开关；
- 内容超过 `maxReviewerChars`：明确报错；
- reviewer 负责规则难以表达的语义与跨文件一致性；它不替代已经配置的硬规则，也不自动修改产物。

节点或任一入边的 review 开启时，PostToolUse 才创建一次隔离语义审查；全部关闭时只执行已启用的硬规则。手动 `/runtime-corrector:check` 和 CLI `check` 不创建隔离 session。

## 输出配置

```yaml
output:
  persist: true
  mode: centralized
  directory: .runtime-correction
```

| 字段 | 值 | 说明 |
|---|---|---|
| `persist` | `true/false` | 是否写诊断文件 |
| `mode` | `centralized` | 集中写入 `directory` |
| `mode` | `adjacent` | 写入触发文件所在目录下的局部 `.runtime-correction/` |
| `directory` | 路径 | 集中模式目录，默认 `.runtime-correction`；推荐使用项目相对路径 |

bundle 任一成员写入都会启动当前快照的语义审查。不完整 bundle 中，已有文件仍接受语义检查，依赖缺失成员的规则保持 `pending`。

`persist: true` 时，每次快照检查的 `diagnostic.md` 与 `patch.diff` 始终成对产生；没有安全候选 Patch 时写入 0 字节 diff。`persist: false` 时不创建 Round 或 Latest 文件，但 PostToolUse 仍会在隔离 fork 中完成语义审查并把结果返回主 Agent。旧配置中的 `generateDiff` 与 `diffStrategy` 会被忽略。

输出按“可变 Latest”和“不可变 Runs”分层，文件名只表达内容类型：

```text
.runtime-correction/
├── latest/<stage>/<artifact-key>/
│   ├── diagnostic.md
│   ├── patch.diff
│   └── spec.md       # failed
└── runs/<stage>/<artifact-key>/<run-id>/
    ├── diagnostic.md
    ├── patch.diff
    └── spec.md       # failed
```

每次匹配写入先执行已启用硬规则；节点或直接入边存在已启用 review 时，再创建一次性隔离 fork。两类 review 全部关闭时跳过 fork。之后统一校验候选 Patch 并执行 `git apply --check`，再创建不可变的 `runs/<stage>/<artifact-key>/<run-id>/` 目录并刷新同一 stage/artifact 的 `latest/` 目录。因此诊断和 diff 属于同一轮，不存在稍后回填覆盖新结果的问题。

## Limits

| 字段 | 作用 | 插件与 `init` 模板默认值 |
|---|---|---:|
| `maxRelatedFiles` | 一次检查最多读取的 artifact 数 | 20 |
| `maxFeedbackChars` | 非失败反馈的字符上限；失败时完整 Stage 地图为避免信息缺口不截断 | 12000 |
| `maxReviewerChars` | 单个 reviewer 字符上限 | 6000 |
| `semanticReviewTimeoutMs` | 单次隔离语义审阅超时，范围 `1000`～`86400000` 毫秒 | 1200000 |

在项目 `.runtime-corrector/config.yaml` 中设置时间（单位：毫秒），例如语义评审 30 分钟、角色评审默认 20 分钟、终审角色 90 分钟：

```yaml
limits:
  semanticReviewTimeoutMs: 1800000
reviewers:
  defaults:
    timeoutMs: 1200000
  stopReviewer:
    timeoutMs: 5400000
```

角色时间的优先级为 `reviewers.<role>.timeoutMs` > `reviewers.defaults.timeoutMs` >
`limits.semanticReviewTimeoutMs` > 20 分钟。基线抽取和裁决也遵守显式配置，不再通过内部下限延长时间。
所有角色字段与语义评审字段均校验整数及 1000～86400000 的范围；配置超出范围会报错。
同一次评审的格式修复、续问共用原截止时间；宿主取消、Hook 窗口和 RC 总评审窗口仍可使实际评审提前结束。
OpenClaw 的原生终审使用 RC 自己的总窗口；`stopCorrection.assessmentTimeoutMs` 属于多阶段总预算，不是单个角色的超时。
未命中 artifact、stage 已关闭或语义审阅未启用时，插件仍会快速返回，不会等待配置的完整时长。

## 高级兼容配置

只有在项目不存在 `.runtime-corrector/config.yaml` 时，才读取 `.runtime-corrector.json`。它支持旧版内置 knowledge，以及扩展模块：

```json
{
  "$schema": "<runtime-corrector>/config/schemas/project-config.schema.json",
  "version": 1,
  "artifacts": [
    {
      "stage": "ir",
      "type": "ir",
      "format": "markdown",
      "patterns": ["**/ir.md", "**/*.ir.md"],
      "relatedPatterns": [],
      "knowledge": ["ir/default"]
    }
  ],
  "ignorePatterns": ["**/.runtime-correction/**"],
  "extensions": {
    "matcherModule": "./tools/runtime-corrector-matcher.mjs",
    "collectorModule": "./tools/runtime-corrector-collector.mjs"
  },
  "output": {
    "persist": false,
    "mode": "centralized",
    "directory": ".runtime-correction"
  },
  "limits": {
    "maxRelatedFiles": 20,
    "maxFeedbackChars": 12000,
    "maxReviewerChars": 6000,
    "semanticReviewTimeoutMs": 1200000
  }
}
```

将 `$schema` 中的 `<runtime-corrector>` 替换为本机插件目录；它为编辑器提供字段校验，
运行时仍会经过同一个策略编译器做语义约束。

自定义扩展契约见 [外部接口参考](interfaces.md#自定义-matcher)。

## 版本 2 任务与 reviewer 配置

版本 1 保持 artifact、node/edge 和规则兼容；使用任务能力时设置 `version: 2` 并显式开启所需功能。最小配置见 [快速开始](tutorial.md)，规范 Stop 字段和旧字段迁移见 [Stop 审查](stop-task-review.md)。

```yaml
version: 2
artifacts: []
dynamicGroundTruth:
  enabled: true
  evidenceCapture: minimal
  materialRoots: [docs]
  panel:
    size: 2
    adjudicator: true
skillCorrection:
  enabled: true
  selection:
    mode: include
    include: [documents]
    exclude: []
  completionCheckIntervalTurns: 10
  maxWatchTurns: 30
  maxFeedbacksPerSkill: 1
artifactCorrection:
  groundTruthReviewEnabled: true
  stageMetricsEnabled: true
stopCorrection:
  enabled: true
  maxCorrectionsPerSession: 3
  maxCorrectionsPerFlow: 3
  assessmentTimeoutMs: 1200000
  feedbackReserveMs: 180000
  reviewGroupSize: 3
reviewers:
  defaults:
    timeoutMs: 1200000
  onboardingAdjudicator:
    session: independent
    provider:
      baseUrl: https://provider.example
      apiKeyEnv: REVIEWER_API_KEY
      model: registered-model
```

`panel.size: 0` 关闭 onboarding 小组，保留增量抽取。角色 `session: fork` 复用父上下文的隔离分叉，`detached` 使用环境身份新建会话，`independent` 使用指定提供器新建会话。OpenClaw 使用原生 reviewer 路径，模型须按宿主注册配置。角色级设置优先于 `reviewers.defaults`，再回退到 `limits.semanticReviewTimeoutMs` 和 20 分钟默认值；格式修复共享该角色绝对截止。

`compactionRestore.enabled` 默认为 `false`，开启后 OpenClaw 在压缩后的首次提示构建中从原文存档恢复需求，最多注入 24 KiB。

`reviewers.modelPolicy` 可使用 `off`、`critical-gates`、`all` 预设；critical-gates 仅覆盖 onboardingAdjudicator 与 stopReviewer。显式角色配置优先。写出配置时预设展开为角色字段。缺失密钥环境变量时记录 `REVIEWER_PROVIDER_DEGRADED` 并按实现回退，独立身份不会把父凭据送往第三方。抽取降级状态如 `DERIVED_CONFIG`、`ONBOARDING_DEGRADED` 可在任务日志中核对。

配置 Schema 是字段校验来源：`config/schemas/project-config.schema.json`；运行时仍须通过统一策略编译器的语义约束。

## 需求框架

```yaml
requirementFrame:
  enabled: false
  blocking: false
  proposers: 3
  inject: true
  review: true
  checks: false
  timeoutMs: 600000
```

默认关闭。启用需要 OpenClaw 的版本 2 项目配置，以及通过 `artifactCorrection.originalRequirementsEnabled` 或
`stopCorrection.originalRequirementsBasis` 开启用户消息记录。观察模式下不生成。
`proposers` 接受 1 至 3，`timeoutMs` 是生成过程的总时限，单位为毫秒。非法值使用上面的默认值。

审查模型由 `reviewers.requirementFrame` 指定，未单独配置时沿用 `reviewers.defaults`。
需求框架以任务开始时的 Git 提交和用户消息为依据。结果保存在项目状态目录的
`requirement-frame/<会话哈希>/frame.json`。

- `blocking: false` 或省略时，MA 可先开始模型请求，RC 在后台准备需求框架。`inject: true` 时，已保存的简报可在用户回合开头送达，新生成的简报可随工具结果送达。
- `blocking: true` 时，MA 原生聊天接纳真实用户的新回合后，首个业务模型请求会等待提议、复核、筛选和框架写入。`inject: true` 将按本轮输入重新生成的简报加入首个请求。`inject: false` 在框架结算后发出原请求。
- 阻塞准备使用 `timeoutMs`，包括等待私有 Agent 名额的时间。MA 聊天显示准备进度；超时、生成失败或简报无可发布内容时提示原因，继续处理原请求。用户取消会结束等待并取消该回合的准备。

RC 自动续修直接沿用原需求、用户已确认的澄清和当前偏差。同一任务已有匹配开工提交的简报时，续修会得到可读路径和最多三处相关段落。用户另行发送补充需求时，按新的用户回合准备。
`review` 启用 Stop 对匹配任务开始提交的框架逐项记录处置，并在已有偏差反馈后追加复现要求。

`checks` 默认 `false`。开启后额外运行“项目规则”和“验证要求”两个检查项提议者，从任务开始提交的项目文档中找出本任务会触发的规则，选中的检查项编号为 K1、K2……。每个提议者只在其指标族至少有一个开启的 Stop 指标时运行；仓库中没有 Markdown 文档时不运行。检查项进入简报，并在 `stopCorrection.originalRequirementsBasis` 开启时并入终审清单。详见 [纠偏检查体系](correction-checklist.md)。
