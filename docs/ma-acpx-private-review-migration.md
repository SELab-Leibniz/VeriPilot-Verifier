# RC 的 OpenCode 私审迁移到 MA 委托入口

RC 的 OpenCode 私审可在 Windows 上调用 MA 随包的 ACPX。直接启动 `opencode acp` 仍是默认方式。MA 负责主任务及续修。

## 接入顺序

RC 使用 OpenCode 做私有评审，自己校验工具回执并完成澄清、简报和终审。

```mermaid
flowchart TD
    RC["RC 私审与证据校验"] --> S["同一套私审会话接口"]
    S -->|现有| D["RC 直连 OpenCode ACP"]
    S -->|首版| C["RC 调用 MA 随包的 ACPX"]
    S -->|未来| M["MA 委托层的私审入口"]
    D --> O["OpenCode"]
    C --> O
    M --> O
```

RC 从 Gateway 的 MA 资源目录定位随包 ACPX。部署目录无法自动定位时，在 Gateway 进程环境中设置 `RUNTIME_CORRECTOR_ACPX_CLI`，指向随包 `claw-plugin/acpx/node_modules/acpx/dist/cli.js` 的绝对路径。RC 按评审创建隔离配置，显式传入现有 OpenCode 可执行文件，并沿用 RC 的模型配置。`--mcp-config` 接收本轮私有工具，`--format json --json-strict` 用于读取原始 ACP 消息。

在 Gateway 的 `openclaw.json` 中设置 `plugins.entries.runtime-corrector.config.privateAgent`，重启 Gateway 后为新开的 RC 私审会话生效。

```json
{
  "backend": "opencode",
  "transport": "acpx"
}
```

`backend` 选择评审引擎，`transport` 选择调用方式。设为 `direct` 或省略该字段即可使用直连。MA 全局的 `acp.backend` 继续用于 MA 自己的 ACP 委托。

## RC 的接缝

`lib/openclaw/opencode-reviewer-agent.mjs` 准备隔离目录和模型，再创建会话适配器。会话接口有 `open`、`setOption`、`prompt` 和 `close`，以回调接收原始 `session/update`。直连适配器在同一文件，ACPX 的命令行、取消、临时工具配置和进程管理在 `lib/openclaw/opencode-acpx-session.mjs`。后端和调用方式在 `lib/openclaw/runtime.mjs` 选择。

两种入口共用 `lib/openclaw/headless-agent-transport.mjs` 的私有工具服务和回执校验。RC 提供已授权的工具，并核对实际模型、会话归属、调用参数和工具返回。有效裁决经 `lib/openclaw/task-session.mjs` 的私审会话进入简报或 Stop 终审。

将来接入 MA 委托入口时，会话接口继续交付以下信息。

- **建会话或续接。** 接收本轮任务身份、隔离的工作目录及模型配置、私有工具清单、期限和可选的续接身份。返回实际后端会话 ID 和可核对的模型、模式。
- **运行并接收事件。** 工具事件带上所属会话、调用 ID、原始工具名、参数、状态和原始结果。保留压缩及失败等会影响续接的事件。RC 用真实回执进行证据校验。
- **取消和结算。** 按确切会话和本次调用取消或关闭，传回实际结束原因。续接失效、模型不符或回执无法绑定时，沿用 RC 的显式失败结算。短期工具令牌和供应商凭据走受保护的会话配置，日志保留核查所需的标识和结果。

## 以后统一到 MA，哪里会改

未来复用 MA 的 ACP 委托会话管理，在该层提供供 RC 调用的私审入口。MA 接手启动、流式传输和会话清理。RC 侧在创建会话适配器的位置增加 MA 驱动，将原始事件交给同一份证据校验。随后在 `lib/openclaw/runtime.mjs` 和 `packaging/hosts/openclaw/openclaw.plugin.json` 增加调用方式。

目前观察到的 MA 接口差距如下。开始迁移时先按届时安装的版本核对这些位置。

- **建会话参数。** MA 的 `resources/claw-plugin/acp-bridge/index.ts` 中，`acp.initialize` 当前接受 Agent、工作目录、后端和续接 ID 等字段。随包 `AcpRuntimeEnsureInput` 缺少逐会话 MCP 工具参数。私审入口需要把本轮 RC 工具、隔离环境和模型配置传到实际启动处。
- **工具事件。** 随包 ACPX 运行时会保留原始参数和部分结果字段，现有归一化事件缺少工具原名。私审入口要交付能绑定到该会话和调用的完整工具回执。
- **回合归属。** MA 的普通聊天路径在 `reply_dispatch` 中处理广播和重试。RC 私审使用独立的会话与结算路径。查验模型实际生效、续接身份及取消对象，并把失败交回 RC 处理。

RC 侧的迁移因此可以集中在适配器与配置。MA 侧的工期取决于上述契约能否由届时的委托接口提供。

## 迁移验收和切回

1. **先回放同一套用例。** 在直连和新入口上使用同样的私有工具与输入。核对两条同参读取乱序返回时各有一条真实回执，篡改或复用回执时保留校验拒绝。核对同一私审会话补交、模型不符、续接失效、超时和取消。
2. **再验证真实私审。** 固定上游模型、任务起始源码和评审配置。确认 OpenCode 收到工具结果后提交有效裁决，澄清简报确实进入 MA 开工请求，正常结束进入任务级终审。触发续修时，由同一 MA 业务会话接收反馈，并沿原入口复验。
3. **按新会话切换。** 现有私审用原入口收尾，新会话显式选择 MA 委托入口。日志中记录所选入口、实际模型和后端会话 ID。出现差异时，将后续新私审切回已验证的入口，保留现场回执和当前评审状态。

OpenCode 会话与回执的回归入口为 `node --test test/opencode-reviewer-agent.test.mjs`。运行前设置 `RUNTIME_CORRECTOR_ACPX_CLI` 可运行使用实际随包 CLI 的用例。阻塞式简报和 Stop 回归分别在 `test/requirement-frame.test.mjs` 和 `test/stop-checklist-navigation.test.mjs`。

本机使用随包 ACPX 0.11.2 与 OpenCode 2.4.4 连接本地模拟模型端点，核对实际模型请求、真实 MCP 工具返回和同会话续接。生产上游模型与完整 MA 业务回合仍需按上面的实跑步骤验证。

随包 ACPX 0.11.2 未声明 OpenCode 的压缩事件能力。RC 能接收已发出的压缩事件与上下文溢出错误。长会话的压缩通知需单独验证。
