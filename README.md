# Runtime Corrector（运行时纠偏器）

[English](README.en.md) · [文档导航](docs/README.md) · [配置](#配置)

在宿主 Agent 工作时检查产物、需求基线和完成证据，将有依据的偏差交回主 Agent 修复。插件保留 Claude Code、CodeAgent 和 OpenClaw 三种宿主；默认构建面向 MatrixAssistant 的 OpenClaw 产物。

插件不直接修改业务文件。版本 1 支持项目规则、Schema、工作流入边和隔离语义审阅；显式启用的版本 2 增加 Ground Truth、Skill 看护、M01–M16 和有预算的 Stop 纠偏。允许停止与验收通过是不同结果，证据不足必须保留 UNVERIFIED。

Claude、CodeAgent 和 OpenClaw / MatrixAssistant 的默认 Stop 共用单会话审查引擎，自行规划并完成分类、逐项验收和文件质量审查，直接按需读取当前工作区及所需外部文件，不创建代码仓副本。Git diff、宿主编辑记录、计划、清单和笔记工具帮助组织审查；结论仍须通过原文读取、证据归属和变更校验。详见 [Stop 审查](docs/stop-task-review.md)。

## 安装

在源码目录执行：

```sh
npm run build:plugins
```

- Claude Code：`claude --plugin-dir ./dist/runtime-corrector-claude`
- CodeAgent：用宿主插件安装流程选择 `dist/runtime-corrector-codeagent`。
- OpenClaw：`openclaw plugins install ./dist/runtime-corrector-openclaw`。
- MatrixAssistant 市场可运行 `npm run build:ma` 并上传 `dist/runtime-corrector-<版本号>.tgz`，选择 `client` 模式。也可使用内置 OpenClaw CLI 安装原生包。 [MA 市场发行包](docs/ma-market.md) · [宿主指南](docs/openclaw.md)

只构建默认宿主使用 `npm run build:plugin`，指定宿主使用 `npm run build:plugin -- --host claude`。源码根目录不提供安装 manifest，安装时选择构建后的目录。

Claude/CodeAgent 的 CLI 与 Hook 要求 **Node.js >= 18**，支持 Windows、Linux、macOS。Claude 产物包含 `.claude-plugin` 并读取 `CLAUDE_PLUGIN_ROOT`；CodeAgent 产物包含 `.cac-plugin` 并读取 `CODEAGENT3_PLUGIN_ROOT`。根路径在执行前规范化并校验，包括 Windows Git Bash 的盘符路径。OpenClaw 原生入口仅适配 `2026.7.1-2` 和 `2026.10.3`，Node 要求与自动续作边界见宿主指南。

三种宿主的产物仅使用 Node.js 内置模块，不包含旧 Stop 工作者、TypeBox 副本或其依赖锁文件；安装无需下载 npm 依赖。旧审查引擎与依赖仅保留在仓库的显式开发对照中，不读取或修改宿主及其他项目的安装。

OpenClaw / MatrixAssistant 插件加载后，可由管理员在 Session 中执行 `/rc-setup`，初始化 RC 的模型、超时、Hook 权限和主 Agent 工具授权。已有模型和超时配置保留，默认使用宿主热加载；项目和会话开关保持原样。详见[宿主初始化说明](docs/openclaw.md#在-session-中初始化宿主设置)。

当前新项目模板采用用户指定的默认配置：关闭 OpenSpec 阶段与文档审查，开启原文 Stop 的完整逐项审查及需求框架检查，M08、M12 关闭，其余 M 指标开启；实现纠偏和 Skill 看护关闭。项目默认开启，首次登记会话默认关闭。已有项目配置继续沿用原有字段与缺省行为。

Session 已选择项目后，可依次执行 `/rc-project init`、`/rc-session on`。`init` 保留插件内模板的开关和预算，将默认评审及各角色显式模型改为当前宿主 RC 的 `reviewerModel`，默认评审及 Stop Reviewer 超时两小时；已有项目配置不覆盖。`/rc-project on|off|status` 控制整个项目，`/rc-session-default on|off|status` 控制首次登记会话的默认选择；已登记会话不受默认值变化影响。详见[项目与会话命令](docs/session-control.md#在-session-中初始化和开关)。

多 Session 的 until_pass 使用 RC 独立控制页管理审查状态与可编辑待办；每轮正常结束后才审查，需要修复时另起运行。仅修改 RC，无需改动 MA 原生界面。见[方案与使用方式](docs/until-pass-dispatch.md)。

外部前端可读取项目的 `.runtime-correction/session-runtime-status.json`，或调用 `rc-status`、`rc-refresh`、`rc-terminate` 脚本及对应函数，查询、即时自检或终止指定 Session 的当前轮纠偏。终止后用户待办正常接续，Session 纠偏开关保持原值。见[运行状态与控制接口](docs/session-runtime-status.md)。

原生私有 Agent 后端支持两种审批模式，可在 RC 运行控制台按会话切换，或执行 `/rc-mode normal`、`/rc-mode unattended`、`/rc-mode status`。**普通模式**在所属 MA 聊天显示原生确认卡，用户允许后继续调用。**无人值守模式**自动授权本次 RC 后台运行已登记的工具。Claude Code 和 OpenCode 无头后端共用 RC 为本次任务预授权的工具清单。MA 主任务与续修使用宿主审批。

审批转接在网关启动时接入 MA 已有的本地审计服务，不修改 MA 文件，不切换全局 `monitor` 模式。安装新包后需重启 MA；已有审批连接时拒绝中途接管。普通模式的确认等待默认最多 5 分钟，且受本次后台任务剩余时限约束；取消、过期、连接失败都拒绝原调用，迟到的确认不再生效。控制台会显示连接是否可用及待确认数量。模式由已认证用户保存，项目文档或模型消息不能切换模式。可在宿主 RC 插件配置中设置 `approvals.mode`（`normal` / `unattended`）和 `approvals.confirmationTimeoutMs`；会话选择覆盖默认值。

Skill 执行看护支持原文按需检索、私有持久笔记和宿主阶段提示，见[效率方案与验证](docs/skill-care-efficiency.md)。

## 快速开始

在目标项目中调用 `/runtime-corrector:init`；OpenClaw 使用 `runtime_corrector` 工具：

```json
{"command":"init"}
```

初始化不会覆盖已有策略。通用模板的阶段默认关闭：先在 `.runtime-corrector/config.yaml` 声明实际文件、规则和 reviewer，再启用需要的阶段。OpenClaw 自动模式要求项目已存在有效配置；可先在该项目运行 `node <插件目录>/scripts/cli.mjs init`，或复制最小配置。项目选择与启停见 [Session 项目](docs/session-projects.md)。

```sh
node <插件目录>/scripts/cli.mjs validate --cwd <项目目录> --format json
node <插件目录>/scripts/cli.mjs stages --cwd <项目目录> --format json
node <插件目录>/scripts/cli.mjs check docs/requirements.md --cwd <项目目录> --format json
```

CLI `check` 执行确定性检查并返回待执行的语义审阅请求；宿主 Hook 才负责启动隔离审阅。可以直接复制 [最小规则项目](examples/simple-project/) 或 [Stop 配置](examples/stop-metric-switches/.runtime-corrector/config.yaml)。详细步骤见 [快速开始](docs/tutorial.md)。

## 配置

项目 YAML 决定检查哪些内容，以及 MatrixAssistant（MA）何时开始本轮工作。Gateway JSON 决定 RC 私有 Agent 如何排队。可以独立调整这两处。

### 项目配置

在项目根目录编辑 `.runtime-corrector/config.yaml`。首次使用时先初始化项目。将需要的字段合并到现有配置中，保留项目已有的规则。

- `enabled` 控制整个项目的纠偏开关。`sessionDefaults.enabled` 决定首次登记的会话默认开关。在 MA / OpenClaw 中，可用 `/rc-session on`、`/rc-session off` 和 `/rc-session status` 管理已有会话。
- `enabledStages`、`artifacts` 和 `stopCorrection` 决定检查阶段、产物类型和 Stop 审查范围。`stopCorrection.metrics` 可以逐项开关验收指标。
- `reviewers.defaults` 和 `reviewers.<角色>` 设置评审模型、时限和输出预算。角色设置优先于评审默认值。完整字段见[项目配置参考](docs/configuration.md)。

#### 需求澄清与阻塞启动

在 v2 项目配置中合并以下片段，让 MA 等待本轮简报后发出首个业务模型请求。生成框架还需要记录用户消息。示例通过 `stopCorrection.originalRequirementsBasis` 开启记录，也可以用 `artifactCorrection.originalRequirementsEnabled`。

```yaml
version: 2
stopCorrection:
  originalRequirementsBasis: true
requirementFrame:
  enabled: true
  blocking: true
  inject: true
  timeoutMs: 600000
```

- `requirementFrame.enabled` 控制是否生成需求框架，省略时为 `false`。
- `requirementFrame.blocking` 默认为 `false`。MA 按原有流程开始工作，RC 在后台准备框架。设为 `true` 后，MA 接纳真实的新用户回合时，会等提议、复核、筛选和框架写入结束。
- `requirementFrame.inject` 默认为 `true`。开启阻塞时，首个业务模型请求会带上根据本轮输入生成的简报。关闭阻塞时，简报仍可按原有时机随回合或工具结果送达。只开启阻塞并将注入设为 `false` 时，MA 等框架结算后发出原请求。管理员可通过 `/rc-setup` 初始化宿主的提示注入权限。
- `requirementFrame.timeoutMs` 是准备总预算，单位为毫秒，缺省为 `600000`（10 分钟）。排队和冷却都计入预算。若宿主 Hook 的时限更短，以较短的时限为准。
- `requirementFrame.proposers` 设置代码提议者数量，取值为 `1` 到 `3`，默认 `3`。`requirementFrame.review` 默认为 `true`，将匹配的框架纳入 Stop 审查。`requirementFrame.checks` 默认为 `false`，开启后会根据启用的 Stop 指标生成项目规则和验证检查项。

阻塞期间，MA 聊天会显示准备进度。超时、生成失败或简报无可发布内容时，MA 提示原因后继续处理原请求。用户取消会结束本轮等待和准备。

初始化模板显式开启框架和检查项，并将 `requirementFrame.timeoutMs` 设为 `1200000`（20 分钟）。可用 `reviewers.requirementFrame.model` 单独指定框架模型，省略时沿用评审默认模型。自动续修沿用原需求、已确认的澄清和当前偏差。用户另发补充需求时，按新回合准备。[需求框架字段与行为](docs/configuration.md#需求框架)

### Gateway 配置

编辑当前 Gateway 读取的 `openclaw.json`。默认文件位于用户目录下的 `.openclaw/openclaw.json`。若设置了 `OPENCLAW_CONFIG_PATH`，使用它指向的文件。若只设置了 `OPENCLAW_STATE_DIR`，使用该状态目录下的 `openclaw.json`。在 MA 中应编辑其内置 Gateway 的配置。

将以下值合并到 `plugins.entries.runtime-corrector.config`，然后重启对应的 Gateway。例子让一个 Gateway 内的 RC 私有 Agent 串行执行，两次运行之间至少间隔一秒。

```json
{
  "plugins": {
    "entries": {
      "runtime-corrector": {
        "config": {
          "agentConcurrency": 1,
          "agentCooldownMs": 1000,
          "stopReviewConcurrency": 3
        }
      }
    }
  }
}
```

- `agentConcurrency` 是同一个 Gateway 内 RC 私有 Agent 的并发上限，接受 `1` 到 `32` 的整数。需求澄清、基线提取和 Stop 评审等任务共用名额。设为 `1` 即串行。省略时，各阶段使用原有调度规则。
- `agentCooldownMs` 只在 `agentConcurrency` 为 `1` 时生效，接受 `0` 到 `2147483647` 的整数毫秒值，默认 `0`。冷却从上一次原生运行结算时开始。首个 Agent 可以直接启动。
- `stopReviewConcurrency` 是同时进入后台 Stop 审查的会话数，接受 `1` 到 `32` 的整数，默认 `3`。Stop Reviewer 仍受私有 Agent 并发上限约束。
- `privateAgent.backend` 选择 `native`、`claude-code` 或 `opencode`。MA 市场包默认用 Claude Code。`reviewerModel` 可为原生和 OpenCode 后端选择宿主的 `provider/model`。`reviewerTimeoutMs`、`hookTimeoutMs` 和 `businessRunTimeoutMs` 分别设置评审时限、RC 审查及外层回复等待预算、业务续修执行时限，单位为毫秒。 [私有 Agent 后端](docs/openclaw.md#rc-私有-agent-后端)
- `approvals.mode` 和 `approvals.confirmationTimeoutMs` 设置原生私有 Agent 的默认审批模式和确认等待时间。 [宿主指南](docs/openclaw.md)

RC 私有 Agent 从取槽到原生运行结算占用名额。MA 等待期间，槽位供 RC 私有工作使用。不同 Gateway 各自调度。要让 RC 串行且 MA 继续按原流程启动，将项目的 `requirementFrame.blocking` 设为 `false`。[并发与冷却说明](docs/openclaw.md#rc-agent-并行度)

## 例子：写代码的会话开启纠偏，只做 review 的会话关闭

这里的**项目**就是一个代码文件夹，**Session** 就是一个聊天会话。假设同一个项目里有两个会话：A 负责写 Python 快速排序，B 只负责看代码。

**第 1 步：允许这个项目使用 RC。** 项目应已完成初始化，保留原有配置，在 `.runtime-corrector/config.yaml` 中设置：

```yaml
# 这个项目允许使用纠偏
enabled: true

# 第一次登记的新会话，先默认关闭
sessionDefaults:
  enabled: false
```

根级 `enabled` 控制整个项目；`sessionDefaults.enabled` 只是新会话的初始选择，修改它不会覆盖已有会话的选择。两个字段省略时都按 `true` 处理。

**第 2 步：进入会话 A，发送这条命令。**

```text
/rc-session on
```

效果：A 允许运行项目已经配置好的纠偏功能。产物、Skill、Stop 哪项关闭，就仍然关闭。

**第 3 步：进入会话 B，发送这条命令。**

```text
/rc-session off
```

效果：B 可以继续聊天、看代码，RC 不再审查 B，也不影响 A。

**第 4 步：在各自会话里确认结果。**

```text
/rc-session status
```

先看这三个返回字段：

- `requestedEnabled`：这个会话选择了开启还是关闭。
- `effectiveEnabled`：现在实际上是否允许 RC 运行；界面开关应显示这个值。
- `reason`：为什么关闭。`null` 表示没有阻断原因；`RC_PROJECT_DISABLED` 表示整个项目已关闭。

如果想让 A、B 都暂停纠偏，把项目根级 `enabled` 改成 `false`。改回 `true` 后，A 恢复开启，B 仍关闭。文件改动会在下一次消息、状态查询或其他检查点生效。会话选择保存在 `.runtime-corrector/sessions.local.yaml`，重启后仍保留。

## 例子：给宿主界面加一个“本会话纠偏”按钮

“宿主”指 MatrixAssistant / OpenClaw。宿主开发者用下面两个接口；自己在会话里操作时，用上面的命令即可。

**第 1 步：拿到当前会话身份。** 从宿主的当前 Session 记录读取，下面只是示例值：

```js
const target = {
  sessionKey: "agent:main:coding",
  sessionId: "instance-a",
};
```

- `sessionKey`：要控制哪个会话。
- `sessionId`：该会话当前这一次的实例编号；重置会话后要重新读取。

**第 2 步：读取按钮当前状态。** `gateway` 是宿主已经登录并连接好的通信客户端。

```js
const status = await gateway.request("runtime-corrector.session.get", target);
// 按 status.effectiveEnabled 显示开或关。
```

**第 3 步：用户点击开启时，保存明确的目标值。**

```js
const saved = await gateway.request("runtime-corrector.session.set", {
  ...target,
  enabled: true,
});
// 按 saved.effectiveEnabled 更新按钮；有阻断原因时显示 saved.reason。
```

这里的 `enabled: true` 表示开启，改成 `false` 就是关闭。调用失败时显示错误，不能当作已经保存。项目总开关仍在配置文件中修改，目前没有项目开关接口。

两个接口在 `lib/openclaw/session-control.mjs` 注册，由插件入口 `lib/openclaw/entry.mjs` 加载。完整返回示例、每个字段的解释、权限及手动检查文件的例子，见[一步步使用说明](docs/session-control.md)。

## 配置与行为

项目可控制阶段、匹配路径、规则、JSON Schema、reviewer、输出目录和审阅时限。版本 2 必须显式启用相应能力。Stop 默认开启 M08、M09、M12、M13、M15、M16，额外文件质量审查默认关闭；每会话和每流程默认最多实际开始三次纠偏。

配置错误与普通 Hook 故障按各入口的 fail-open 约定处理；活动 Stop 无有效结算时保留未验证状态。不要把所有故障都理解成无条件放行。取消、超时、依据变化及额度耗尽均不会伪造 PASS。

- [配置与规则](docs/configuration.md)
- [接口、命令与宿主协议](docs/interfaces.md)
- [工作原理与信任边界](docs/how-it-works.md)
- [Stop 审查与预算](docs/stop-task-review.md)
- [MatrixAssistant / OpenClaw](docs/openclaw.md)

验证与维护命令见文档导航中的维护说明。所有自动测试使用本地受控输入；构建和测试不会启动真实模型评测。

首次运行测试前执行 `npm ci --prefix lib/review-task --ignore-scripts`，安装源码测试使用的独立依赖。缺少 `typebox` 时，`npm test` 会提示此命令，并保留相关测试的失败结果。
