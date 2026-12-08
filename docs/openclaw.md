# MatrixAssistant / OpenClaw 纠偏与 Stop 审查

所有 RC agent 的单次模型输出默认上限为 `32768`（32K）。在项目 `.runtime-corrector/config.yaml` 中配置 `maxOutputTokens` 可统一调整；评审还支持 `reviewers.defaults.maxOutputTokens` 与 `reviewers.<role>.maxOutputTokens`，角色配置优先。覆盖停止分类、Stop 单项/分组/文件质量/实现审查、基线刷新及其他评审，也覆盖受监督执行的私有 worker；格式修复与续问继续应用配置。详见 [Agent 单次输出上限](configuration.md#agent-单次输出上限)。

Stop 前置基线刷新已接入专用抽取 task，支持候选批次、结构化 compact 恢复和事务应用回执，见 [基线 task 协议与验证边界](stop-baseline-task.md)。其他提取入口及审阅角色保留各自协议。构建不会安装到现有 MA。

使用原生私有 Agent 后端时，每次准备审查都会读取宿主当前的 `reviewerModel`，项目显式配置的角色模型优先。进行中的审查使用启动时的模型和证据身份。脚本写入文档时，受限枚举声明的通配符及路径模板，比较执行前后快照以识别修改、新建和删除；遇到链接、枚举上限、超时、取消或不稳定快照时保留未核实状态。

当前生产 Stop 使用共享评估核心和单 Agent 分组逐项提交，主要适配 MatrixAssistant 内置 OpenClaw `2026.7.1-2`。支持的另一版本为 `2026.10.3`，其项目与审阅适配不代表新的自动续作协议已整体验收。完整真实模型、桌面长时边界、进程重启/GT 缓存恢复与 K 分组性能仍待单独验收。构建不会自动安装到现有宿主。

1.10.0 起，新项目模板启用原文文档纠偏和只报告已证实偏差的原文 Stop（B12）。Stop 同时核对原文未要求改变的既有行为。需求基线提取、基线审计、实现纠偏、Skill 看护及压缩恢复在模板中关闭。项目与首次会话仍需显式开启。已有项目配置继续沿用原有字段与缺省行为。

Session 项目解析、显式启用和作用域隔离继续遵循 [Session 项目说明](session-projects.md)。7.1（包括 MA）优先跟随宿主持久化的 `spawnedCwd`，缺失时才使用 `/rc-project bind /绝对项目目录`；自动模式不接受手动绑定。没有有效项目配置时不启动自动审查。

```yaml
stopCorrection:
  enabled: true
  waitMode: until_pass
  maxCorrectionsPerSession: 3
  maxCorrectionsPerFlow: 3
  assessmentTimeoutMs: 1200000 # 每次 Stop 总审查与交付窗口，20 分钟
  feedbackReserveMs: 180000 # 包含在总窗口内，默认第 17 分钟停止审查
  reviewGroupSize: 3 # 同一个 M、同一优先级的最多 K 项，一个 Agent 顺序提交
  fileQualityReviewEnabled: false
reviewers:
  defaults:
    model: registered-provider/model
    effort: low
    timeoutMs: 1200000 # 单角色上限仍受本次 Stop 的共享截止限制
```

`effort` 支持 `off`、`low`、`medium`、`high`、`xhigh`、`max`，默认 `low`。需要请求关闭思考模式时设置 `effort: "off"`；RC 将它原样传给宿主，审查、工具与证据校验继续执行。本机目标 OpenClaw 的 DeepSeek V4 原生兼容路径会显式发送 `thinking.type: "disabled"`；自定义代理及其他模型的实际行为取决于对应适配，详见 [Reviewer 思考强度](configuration.md#reviewer-思考强度)。

实际开始一次业务纠偏才同时扣会话和流程各一次；审阅 Agent、单项保存、通知和排队不扣。任务、GT、配置、模式或需求周期变化都不恢复会话已用次数。已有会话没有可信的逐次启动历史时明确等待迁移核对，不能默认为新会话。

旧 `maxCorrectionsPerEpoch` 只在配置入口映射到 `maxCorrectionsPerFlow`，旧 `waitTimeoutMs` 只映射到本次 `assessmentTimeoutMs`，两者均带弃用提示。新旧同义字段同时出现时报错。移除旧“需求变化清零”和“整条纠偏链共享审查时限”语义。总时限小于默认三分钟预留的测试配置，必须同时显式缩短 `feedbackReserveMs`。

`assessment` 等本次审查结算和有效反馈交付，然后解除 RC 等待；流程最多实际纠偏一次。

`until_pass` 使用[运行结束后的多 Session 调度](until-pass-dispatch.md)：每轮先正常展示最终回复并结束，RC 通过宿主 `agent.wait` 确认终态，再独立判断并执行 Stop 审查。有有效反馈且额度允许时另起纠偏运行；纠偏运行同样先结束，再审查。没有有效反馈或无需审查时执行等待中的用户任务，否则保持空闲。异常或额度耗尽保留真实未通过／未验证状态，不能冒充 PASS。

until_pass 不使用原轮 `revise`，也不让后续聊天请求跨轮等待。`finalizeReviewWaitMs` 的原轮机会窗口仅适用于 assessment。审查、准入和修复使用各自有限窗口；新的 Stop 有新的审查窗口。已实际执行的最后一次 MA 修复仍作有时限的只读复验，不再获得修复额度。

审查与纠偏期间，同一会话的启动位置留给当前纠偏流程。MA 的发送入口核对优先权，繁忙时保留草稿。`before_agent_run` 继续核对实际运行。RC 只读宿主已受理的用户需求。状态查询返回 `inputMode`，取值为 `HOST_DEFAULT` 或 `WAIT`。切换时，旧待办可通过原有只读调度查询核对，后台保留其记录。启动或终态未知时继续核对原运行。

浏览器访问当前 Gateway 的 `/plugins/runtime-corrector/`，使用宿主认证。一个页面管理多个会话，支持会话搜索、状态筛选和分页；选中后显示纠偏概览、当前基线正文、M01–M16 指标及可折叠的响应时间线。响应记录可按反馈正文、轮次、文件、skill、指标全文搜索，按类型、时间和需关注状态筛选，过滤后分页；可复制单条记录链接。历史缺少轮次或回执时显示未知，旧基线或已变化证据下的 PASS 不计作当前通过。后续待办仍可编辑、删除，多个待办按顺序保留，删除待办不停止审查。页面选择与 MA 当前窗口独立，会话列表与标题显示 Session 与项目，避免切错会话。修改与删除校验待办版本，旧页面不能覆盖新内容。插件 config 的 `stopReviewConcurrency` 设置跨 Session 的审查并发上限，默认 3（1–32）；等待并发资源计入审查时限，某个会话不会阻塞其他空闲会话的业务执行。方案、证据语义与复现实验见 [RC 控制台优化](rc-console-plan.md)。

新控制页的原生浏览器认证客户端目前验证于 MA 内置 OpenClaw `2026.7.1-2`。其他版本没有已验证接口时返回不可用，不猜测客户端结构；既有项目与审阅适配的支持范围保持独立。

日常回归使用状态机、持久化恢复、乱序事件、认证、待办编辑竞态和无模型宿主契约测试。控制页另用真实浏览器验证切换会话、草稿保存、过期修改拒绝和响应式布局。完整真实模型及 Electron 桌面长实验仍需单独验收，不能用这些自动化结果替代。

MatrixAssistant 适配通过公开 `before_prompt_build` 和 `before_agent_run` 核对当前反馈与启动准入，通过可信 `model.call.started` 的实际时间计账，使用带确切 `runId` 的 `chat.abort` 停止所属失效续作。原生 user-role 消息只携带反馈引用，正文在接入时重新筛选；插件只在自己的可信转录投影标记内部消息，不改原转录或宿主 UI 标签。宿主执行、模型、工具和审批仍由宿主负责。

宿主缺少已验证的启动门、可信观察或确切运行取消能力时，明确返回 `HOST_START_PROTOCOL_UNSUPPORTED`：保留确认偏差，结束等待，不自动续作，不把 API 成功当实际开始。OpenClaw 2026.10.3 的项目/审阅适配不等于已经验收了这份新的业务启动协议。关闭诊断事件的宿主不能启用依赖可信模型开始观察的自动续作。

MatrixAssistant 内置的 OpenClaw 2026.7.1-2 使用公开 harness 取消接口。调用前按已核验版本只读核对会话索引和运行索引必须指向同一个 RC 创建的活动句柄；身份核对与取消之间不异步让出。旧运行已被用户新运行替换时，不取消新运行。不申请网关管理员权限，也不调用仅限官方插件的通用网关取消接口。

检查器故障不会自动变成业务缺陷，本轮失败组不重派。取消、关闭、项目失效和总截止都有围栏；未知在途请求保留预留待核对，不自动重发。旧 Stop 的有效保存作为历史保留，不能以“放行”替代整体验收通过。

## RC 私有 Agent 后端

在 `plugins.entries.runtime-corrector.config.privateAgent.backend` 选择 RC 私有任务的执行器，重启 Gateway 后生效。私有任务包括需求澄清、基线提取与审计、文档和 Skill 评审及 Stop 验收。MA 继续负责主任务、续修及业务工具审批。省略该字段时，MA 市场包使用 `claude-code`，OpenClaw 原生安装使用 `native`。

- `native` 使用宿主内嵌 Agent 及宿主审批。`reviewerModel` 和项目评审角色使用宿主配置的 `provider/model`。宿主的单条工具输出上限容不下完整证据页时，RC 私审调用使用宿主按模型上下文计算的上限。MA 业务会话沿用原有设置。Stop 遇到私审上下文溢出时，只有收到当前运行的溢出信号才重新打开私审会话，随后沿用已保存的读证和裁决补查。
- `claude-code` 使用 Claude Code 无头模式，读取 Gateway 运行账户的登录和模型配置。`privateAgent.model` 可指定默认模型，项目角色可用 `claude-code/<model>` 覆盖。
- `opencode` 使用 OpenCode 2.x 的无头 ACP。`privateAgent.model`、`reviewerModel` 或项目角色的 `model` 可选宿主配置的 `provider/model`。网关使用所选供应商的端点、模型和凭据创建隔离的 OpenCode 会话。支持 `openai-completions` 和 `anthropic-messages`。可设 `RUNTIME_CORRECTOR_OPENCODE_EXECUTABLE` 为原生可执行文件路径。

在 Windows 上，OpenCode 可通过 `privateAgent.transport: "acpx"` 调用 MA 随包附带的 ACPX。省略时使用 `direct`。Gateway 无法定位 MA 安装目录时，可设置 `RUNTIME_CORRECTOR_ACPX_CLI` 为随包 `dist/cli.js` 的绝对路径。切换入口从新的 RC 私审会话生效。

两个无头后端共用 RC 的项目读取、检索和专用工具清单及预授权，并核对宿主禁用项、工具调用归属和收到的证据。配置错误、后端启动失败和模型不匹配会进入评审错误记录。

OpenCode 私审的 ACPX 接入和后续 MA 委托迁移参见 [RC 的 OpenCode 私审迁移到 MA 委托入口](ma-acpx-private-review-migration.md)。

## RC Agent 并行度

在宿主的 `plugins.entries.runtime-corrector.config` 中设置 `agentConcurrency`，重启 Gateway 生效。下面的示例把私有 Agent 总上限设为 4，把后台终审会话上限设为 3。

```json
{
  "agentConcurrency": 4,
  "stopReviewConcurrency": 3
}
```

`agentConcurrency` 是可选的总上限（1–32）。同一个 Gateway 内，需求澄清提议、反例复核、简报筛选、基线提取和审计、终审及其他 RC 私有评审共同使用这个额度。设为 `1` 会将这些 Agent 调用串行化。省略时仅应用各阶段原有的调度规则。主任务与自动纠偏的业务运行由宿主调度。

`requirementFrame.proposers` 表示代码提议者的数量，规则类提议者也会占用同一并发额度。`stopReviewConcurrency` 约束同时进入后台终审的会话数，默认 `3`（1–32）。不同会话可以并行终审，每轮由一个私有 Agent 读取依据、逐项提交并结算。等待额度会消耗当前阶段的时间预算，运行结算后释放额度。

项目的 `requirementFrame.blocking` 控制 MA 新用户回合何时发出首个业务模型请求。MA 等待简报时无需取得 RC 私有 Agent 名额。设置 `agentConcurrency: 1` 时，私有提议、复核和筛选串行执行；异步模式允许同一回合的业务模型与这些阶段并行。详见 [需求框架配置](configuration.md#需求框架)。

当 `agentConcurrency` 为 `1` 时，`agentCooldownMs` 设置上一次私有 Agent 原生运行结算和下一次运行启动之间的最短间隔。单位为毫秒，取值为 0～2147483647，默认 `0`。例如将 `agentConcurrency` 设为 `1`、`agentCooldownMs` 设为 `1000`，两次私有 Agent 运行之间至少间隔一秒。首个 Agent 可以直接启动，池已空闲到期时，新请求也可直接取槽。

冷却期间的排队时间计入当前阶段的原有预算。排队期间取消或超时的请求会退出队列。开启阻塞澄清时，连续排队的提议、复核和筛选之间的间隔会延长主 Agent 发出首个业务模型请求前的等待。

## Review 超时配置

宿主业务执行与 RC 语义评审使用独立时限。在宿主的 RC 插件配置中设置 `businessRunTimeoutMs: 0`，可关闭实际开始后的自动业务修复截止；准入等待、语义审查、用户取消及作用域失效检查继续生效。省略该字段时保持原有修复窗口行为。宿主自身的任务超时还须单独关闭，不能只改项目 YAML：已核验的 OpenClaw 2026.7.1-2 接受 `chat.send.timeoutMs: 0` 作为原生无任务截止模式。该宿主在内部使用平台最大安全定时器值作为无截止哨兵，不应把较短评测窗口再套在外层。

例如项目的 `reviewers.defaults.timeoutMs`、`limits.semanticReviewTimeoutMs` 与 `stopCorrection.assessmentTimeoutMs` 可继续设为 `1800000`（30 分钟），与宿主业务自然完成相互独立。Stop 的总窗口仍包含基线准备、审查与反馈预留；自动修复结束后的新 Stop 获得自己的审查窗口。

所有语义评审和角色 reviewer 默认 20 分钟，最大 24 小时（1000～86400000 毫秒）。在项目 `.runtime-corrector/config.yaml` 中设置：

```yaml
limits:
  semanticReviewTimeoutMs: 1800000 # 语义评审 30 分钟
reviewers:
  defaults:
    timeoutMs: 1200000 # 所有角色默认 20 分钟
  stopReviewer:
    timeoutMs: 5400000 # 终审角色 90 分钟
```

优先级：角色配置 > reviewers.defaults > limits.semanticReviewTimeoutMs > 20 分钟。未配置基线专用预算时，基线抽取和裁决同样遵守配置。格式修复与续问共用同一个角色截止时间；总评审窗口和宿主取消继续生效。`hookTimeoutMs` 保留为独立审查及外层回复等待预算，默认 20 分钟、普通上限 24 小时；它与单个 reviewer 及多阶段总预算分别配置。`before_tool_call`、`before_prompt_build`、`reply_payload_sending` 和 `agent_end` 的实际超时最多 10 秒。提示与工具进入时的模型审查在后台按序运行，在工具结果或独立 Stop 审查前核对完成；重置和作用域替换会取消旧任务。后台审查在同会话仍有工具进入预检未完成时让行，除非已有调用方在等待它；尚未开始的只读/导航工具审查会合并为一次，因为它开始时读取最新转录。只读/导航工具的预检超过热钩子预算时，只记录该次调用未预检（`RC_PRECHECK_DEADLINE`），迟到预检继续执行，不释放本轮 Stop 审查；写入、命令、Skill、SKILL.md 读取等纠偏入口工具的预检超时仍按 `RC_HOOK_UNAVAILABLE` 使本轮不可验证。工具进入钩子优先级为 5，在 MA 策略插件之后、RTK 命令改写之前记录原始调用。

原生模式在提示或工具进入钩子返回前，对已声明的 MATERIAL 范围保存最初原文字节与哈希；模型等待仍在后台。捕获上限为 16 个根、100 个文本文件、1,000 个目录项、合计 4 MiB 和 2 秒，并受当前钩子的剩余时间与取消约束。超限、缺失、中断或后续材料/范围变化会持久保留 `UNVERIFIED`；工具结果、Stop 和重启不能把替换后的材料重新认作初始依据。内联材料、确定性解析、来源引文和原生冻结副本均复用捕获的原文，发布前再次核对新鲜度；控制页显示对应诊断。需要重新界定原始材料时，应检查材料后显式开启新任务。

大型基线可在插件 `config.baselineLimits` 中单独配置 `timeoutMs`、`maxSteps`、`maxRepairs`、`maxAuditCalls`、`maxExternalRepairs`。例如设置 `timeoutMs: 86400000`、`maxSteps: 2000`，并把三项修复/审查额度设为 `2000`；它覆盖基线角色的普通时限和共享步数，修复与独立审查不重置预算。相应把 `hookTimeoutMs` 设为 `86460000`，Stop 的 `assessmentTimeoutMs` 至少留出完整基线窗口及返回时间；宿主任务和模型网络时限也需足够大。显式设置的更短 `reviewerTimeoutMs`、父级截止和取消继续有效。普通角色默认不变，组件流程见 [Stop 基线任务](stop-baseline-task.md)。

`onboarding-extractor`、`onboarding-adjudicator`、`skill-reviewer`、`artifact-reviewer` 和 `implementation-reviewer` 同样不设 RC 累计字节硬中止条件，上下文窗口与压缩由宿主管理。材料扫描、内联预览、单包披露、输出捕获和原文证据边界继续保留；这些限制分别约束材料准备、传输或证据完整性，不等于按会话累计字节中止审阅。

使用原生私有 Agent 后端时，上述五个角色保留 RC 会话专用工具，并继承所选宿主 Agent 允许的读取、检索等工具；编辑、写入、补丁、命令/进程及代码执行工具禁止使用。RC 在每次私有调用的配置副本追加 deny 并在调用前拦截，宿主原有 profile、全局/模型/Agent 工具策略、显式 deny 及审批规则继续生效。私有会话关闭会将工具包装为执行入口的 Code Mode，直接使用剩余工具；宿主上下文管理和压缩配置保持不变。私有 `rc_progress` 只在所属评审会话有对象时注册。初次调用、格式修复和续问沿用相同策略。基线及停止分类 Agent 同样禁止编辑、写入和执行工具；基线候选保存、审查进度与结构化结果提交等专用工具保留，程序保存自身状态不属于业务文件写入。旧版通用语义审查保留原有只读工具范围。

原生 Hook 等待 reviewer 时，RC 每 30 秒发送标记为 `runtime-corrector.review` 的工具进度 `update`。MA 1.10.1 的桌面主进程会过滤自定义 Agent 流，旧版 `runtime-corrector.progress` 无法刷新空闲检查；新版本经宿主 `session.tool` 和 MA 现有聊天事件入口更新进度。只发送 `update/end`，不发送模型工具调用 `start` 或结果 `result`，不覆盖业务工具错误摘要；阶段提示也不再写入助手正文。定时器不冒充诊断模型进展，不延长原预算；取消、父运行结束及截止时间均停止周期上报。

Stop 等待使用同一通道，只刷新实际受阻的当前请求；已结束主运行的后台审查及尚无 runId 的排队请求不发送保活。兼容验证读取安装包内真实主进程过滤/转发函数和前端计时/工具分支，未知版本或入口变化直接报错。此项已验证 MA `1.10.1` + OpenClaw `2026.7.1-2` 的函数契约，仍不等于完整 Electron 桌面进程的真实长时验收。

## 安装前提

OpenClaw 产物的运行环境要求与安装后的配置方式如下。

### 在 Session 中初始化宿主设置

插件已加载后，由管理员在聊天框发送：

```text
/rc-setup
```

命令启用 RC 及 `allowConversationAccess`、`allowPromptInjection` 两个 Hook 权限；缺少 `reviewerModel` 时读取 OpenClaw 全局默认模型（兼容字符串、`primary` 和已配置的模型别名），缺少 `hookTimeoutMs` 时设置为 `3600000`。已有明确的 RC 模型、超时及其他参数保留。主 Agent 优先选择 `agents.list` 中第一个默认 Agent，否则第一个 Agent；没有列表时使用宿主隐式 `main`。只给该 Agent 追加业务工具 `runtime_corrector`，保留其工具范围和 deny；全局工具配置、其他 Agent 和私有评审工具授权不变。已有非空插件白名单会补入 RC，空或缺省白名单仍保持不限制插件的语义。

安装插件及执行 `/rc-setup` 均不向 `matrix-context-controller.config.bypassSessionPatterns` 注入 `agent:*:runtime-corrector:**`，也不创建该插件的配置；已有规则原样保留。初始化结果包含 `changed`、`changedPaths` 和 `warnings`。MA 安装器只保留旧版安装状态已记录的规则所有权，供禁用或卸载时撤销旧版自行添加的规则；新版安装不会将已有规则认作自身添加。

检测到同一会话的 autopilot 正在运行时，RC Stop 等待其停止自动续作后继续，等待期间不消耗本次审查窗口。已确认终态的旧候选可由宿主准入的新轮次替换，始终重新核对新轮次的终态。未知宿主终态或纠偏预留不能被覆盖。autopilot 的状态读取使用公开的 `autopilot.status` 和确切会话标识；不可用或返回无法核实的状态时，只在控制页提示可能互斥，保留原有 RC 行为，不推断 autopilot 已结束。RC 自己的续修仍须通过原有启动准入。

如果新轮次已完成而旧运行尚未进入可安全交接的状态，RC 保存最新候选身份、文本和预算并标为 `UNVERIFIED`，不声称已经登记，也不覆盖旧宿主终态。候选文本最多保存 200,000 字符，截断会明确标记；控制页提示需要重新发起验收。

命令不接受路径或模型参数，使用宿主 `runtime.config.mutateConfigFile` 的新鲜源配置和 `afterWrite: auto` 写入；宿主负责配置校验、并发保护、备份和重载。重复执行且配置无变化时不再写入。若宿主没有此接口，命令报错，不另行猜测配置文件路径或绕过宿主写文件。

此命令不创建项目配置、不修改项目或 Session 开关，也不登记 `plugins.load.paths`。当前 MA 内置 OpenClaw 默认 `hybrid` 模式会热加载这些变更；正在执行的审查不保证中途切换参数。`gateway.reload.mode: off` 需要手动重启，`restart` 模式由宿主自动请求重启。命令按实际策略提示，不把“已保存”当作“热加载完成”。可信聊天渠道的 owner 或具有 `operator.admin` 的已认证用户才可执行；私有 RC Reviewer/Worker 不可调用。

### 运行环境

项目内默认配置使用 `/rc-project init` 创建，随后可用 `/rc-project on` 和 `/rc-session on` 开启。`/rc-session-default on|off|status` 只控制首次登记会话的默认值。初始化和开关都作用于当前 Session 的真实项目，不修改宿主配置或重启宿主；详见[项目与 Session 开关](session-control.md#在-session-中初始化和开关)。

OpenClaw 产物声明的 Node 范围为 `>=22.22.3 <23 || >=24.15.0 <25 || >=25.9.0`，并须同时满足所安装宿主的更严格要求。产物仅使用 Node.js 内置模块，不包含旧 Stop 复制/分组工作者、TypeBox 或旧依赖锁文件，安装无需 npm 或网络，也不读取或修改宿主及其他项目的 TypeBox。原生 Stop 只接受共享工作区协议；历史分类、分组和复制审查仅用于仓库内显式开发对照，不能通过产品配置启用。

### MA 启动后插件配置消失

MA `1.8.160` 的 `cleanupStalePluginConfigs` 不扫描标准的 `~/.openclaw/extensions`，扫描 `plugins.load.paths` 时只检查 manifest 的 `main`（缺省为 `dist/index.js`），不读取 `package.json` 的 `openclaw.extensions`。因此仅执行 OpenClaw 的 install/enable 后，合法插件仍可能被误判为 stale，并从 `plugins.allow` 和 `plugins.entries` 删除；插件文件仍在。

新版产物已在 manifest 中补齐原生入口 `main`。关闭 MA 后，从本仓库构建、使用宿主内置 CLI 重新安装，再运行一次配置命令：

```powershell
npm run build:plugin
node "<MA安装目录>/resources/openclaw/openclaw.mjs" plugins install --force ./dist/runtime-corrector-openclaw
node ./dist/runtime-corrector-openclaw/scripts/configure-ma-host.mjs
```

配置命令验证已安装入口，将该插件的绝对目录追加到 `plugins.load.paths`，启用 RC 及所需 Hook 权限，保留其他配置，并在写入前备份原文件。重复执行不增加重复路径或重复备份。自定义配置位置可传 `--config <openclaw.json>` 和 `--plugin-root <已安装插件目录>`；如此前清理已删除 RC 模型设置，可显式传 `--reviewer-model <provider/model>` 恢复。命令不会自动读取旧备份或恢复其中的其他设置。重新打开 MA 后生效。

MA 同时会将顶层 `tools.alsoAllow` 精确同步为内置模板，手工添加的 `runtime_corrector` 会在启动时被移除。若需在主助手使用此工具，运行 `node ./dist/runtime-corrector-openclaw/scripts/configure-ma-host.mjs --tool-agent main`，把授权保存到现有 `agents.list` 中 `id: "main"` 的 `tools.alsoAllow`，这个位置由 MA 保留。首次创建该 Agent 的列表时继承当前全局额外工具；已有独立列表则保留其范围，只追加 `runtime_corrector`。全局工具设置、其他 Agent 及所有 deny 规则保持不变；不会给业务助手开放评审员专用的 `rc_progress`。其他助手须使用其实际 Agent ID 显式配置。

RC 必需工具统一列在 `config/openclaw-tool-contracts.json`。构建自动生成安装包的 `contracts.tools`，运行时注册和私有会话授权使用同一份清单，安装后不需要手填内部工具名。逐项审查与基线刷新使用各自的工具组；RC 在每次私有审查的配置副本中自动追加所需授权，再用 `tools.allow` 与运行参数 `toolsAllow` 限定最终范围。用户显式 deny 保留；授权不保存到全局配置，也不把私有工具开放给业务会话。

产物审查的完整协议由程序直接放入私有调用，模型无需到业务工作区外读取插件的 `SKILL.md`；工作区读取限制不因此放宽。编辑后的产物审查不是完成声明：尚未到期的测试复跑、后续产物与最终回复按待完成处理，不能要求每份短计划重述全任务。历史快照仍保持不可变，最终执行证据由后续检查或 Stop 评估。

Stop 检查器失败必须保留真实失败原因及 `UNVERIFIED`，并提供可显示的未验收通知；不能用 `NO_CURRENT_DEVIATION` 掩盖尚未核验，也不会把检查器故障交给业务 Agent 作为修复指令。

MA 的终态通知使用宿主公开的按会话身份追加助手消息接口：校验 `sessionId/sessionKey/agentId`，由宿主管理写锁、幂等和 `session.message` 广播。不读取网关令牌、不申请管理员权限，也不使用仅限官方插件的内部网关接口。MA 1.10.1 会在业务最终消息后的五秒内去重快照；独立审查通知避开该窗口，并在发送前再次核对会话仍有效。追加被拒绝、能力不可用和应答不明都不能记为已送达；应答不明时核对唯一标记，不盲目重发。

冻结的执行记录使用 `execution/` 和 `execution-index.json` 作为审查包内部路径，避免 MA 将旧的 `process/`、`process-index.json` 按 `/proc` 敏感路径误判。这些文件仍受原有快照范围、哈希、读取凭据和宿主审核约束。

合并不自动安装。当前包版本 `1.9.1-openclaw.11-session-projects.15`。从旧受控执行版本迁移时，业务需使用原生 `openclaw`；只移除 RC 自己此前添加的 `runtime-corrector-supervised` 绑定与 `supervisedExecution`，保留其他模型、运行时、凭据、工具、审批及时间设置。新版宿主的 Node 要求以其安装包为准：`2026.10.3` 使用 Node `>=24.16.0 <25` 或 `>=26.1.0`。

```json
{"plugins":{"entries":{"runtime-corrector":{
  "enabled":true,
  "hooks":{"allowConversationAccess":true,"allowPromptInjection":true},
  "config":{"reviewerModel":"registered-provider/model","hookTimeoutMs":1200000}
}}}}
```

保留原 RC 需求账本、来源验证、程序引文、逐项进度/有效部分反馈与可配置三次格式修复。没有引入新总结 LLM、业务执行器或通用调度框架。

### 长任务 Stop 预算

时间、审查轮次、每次修复轮次以及修复次数分别配置。以下配置最多等待 24 小时，每次终审和每次宿主业务修复各最多 2000 个模型响应步骤，最多自动续修 3 次：

```yaml
stopCorrection:
  enabled: true
  waitMode: until_pass
  assessmentTimeoutMs: 86400000
  feedbackReserveMs: 30000
  maxReviewSteps: 2000
  maxRepairSteps: 2000
  maxCorrectionsPerSession: 3
  maxCorrectionsPerFlow: 3
reviewers:
  defaults:
    timeoutMs: 86370000
```

审查步骤通过项目配置传给原生 Stop worker；业务修复步骤按可信模型启动事件计数，同一事件不会重复计数。超出每次修复步骤预算时只终止插件拥有的该次修复，不得中止其他用户回合。原有时间和取消保护继续生效，较短的显式父级预算仍会约束运行。宿主任务、Hook、无进展保护和会话锁也须允许 24 小时；benchmark 入口会统一这些设置。
