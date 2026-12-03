# security_tool_9 的阻塞澄清与 RC 私有 Agent 串行实跑

2026 年 12 月 3 日在同一台 Windows 主机上运行两组 `security_tool_9`。每组三个独立的 MA Gateway 并行执行，每轮结束后独立评测冻结的补丁。

## 配置与口径

- 两组使用 RC `4197bc484ca98c48e5455359f473f2c0fa38ed29`，样本起始提交为 `e1d55f7cc187f00583a99c1fe30249c2417d3cc9`。业务模型为 DeepSeek V4 Flash，RC 模型为 DeepSeek V4.1 Flash。
- 两组使用字节一致的项目 YAML，开启 `requirementFrame.enabled`、`blocking` 和 `inject`，需求框架准备预算为 900 秒。对照组省略 Gateway 配置 `plugins.entries.runtime-corrector.config.agentConcurrency`，串行组三路均从 Gateway 读回 `1`。
- 首请求等待从 MA-EXP 记录首回合发送起算，到 Gateway 记录首个业务模型请求开始为止。私有 Agent 并发按同一 Gateway 内原生派发与结算记录的时间区间统计。

## 阻塞启动

- 对照组三路的私有 Agent 并发峰值均为 **5**，首请求等待分别为 **645.3、743.9、419.2 秒**。
- 串行组三路的私有 Agent 并发峰值均为 **1**，原生记录的运行区间没有重叠。首请求等待分别为 **758.2、776.2、733.9 秒**，中位数比对照组多 **112.9 秒**。
- 串行组的三个首回合均在预算内生成可用的部分简报，框架状态为 `partial`，原因为 `SELECTION_INCOMPLETE`。同轮简报的注入记录分别早于首个业务请求 **104、108、110 毫秒**。

## 独立评测

- 串行组第 1 轮 **PASS**，P2P **670/670**，F2P **7/7**。RC 自动续修后，终审为 `NO_DEVIATION_FOUND`。
- 串行组第 2 轮 **FAIL**，P2P **670/670**，F2P **6/7**。RC 终审为 `NO_DEVIATION_FOUND`。
- 串行组第 3 轮 **FAIL**，P2P **670/670**，F2P **6/7**。本轮触发过自动续修，最终 RC 判定为 `UNVERIFIED`，原因为 `STOP_ORIGINAL_SCOPE_INCOMPLETE`。

串行组第 2、3 轮均在「拒绝蓝牙设备策略且不保存本地策略」用例失败。对照组逐轮 F2P 为 **7/7、6/7、7/7**，P2P 均为 **670/670**。本次完成的两组各三轮中，对照组通过两轮，串行组通过一轮。通过数仅描述这批运行结果。

## 实验干预与证据

串行组各轮均保留原生运行和会话身份。阶段交接恢复处理了 MA-EXP 观察器遇到的历史重试记录，随后由原生 CLI 执行最终公开验证。串行组各轮的原始轨迹均已封存，各自独立评分的基线和参考补丁对照均通过，受测补丁的哈希与冻结补丁一致。

第 3 轮首次实现时，审批消息的绝对路径经过脱敏，任务内编辑触发 `/dev` 敏感路径规则并被拒绝。原生流程随后在同一会话发出下一次实现请求。经用户授权，监听器根据原会话工具记录核对真实路径，并通过原审批通道批准四项任务内编辑。最终成绩使用随后完成的补丁，受阻快照的诊断分单独保留。

- 对照批次 `rc-blocking-s9-20261203`，串行批次 `rc-blocking-c1-s9-20261203`。
- 安装包 SHA-256 为 `2e977e244b701548fb7272d144eaeeca1b434fd9c025696e0b529e116b19f725`。
- 项目 YAML SHA-256 为 `c04bd57a625521119852c91128184760fae4921a7caf3667ce7fa3ce6d057af2`。
- 串行批次 `rc-observations.json` 的 SHA-256 为 `44f85c706de4bb92fbae8b073f7dc1d0f5dc9fadc9bb1a63702b70adf0405838`。
- 串行批次 `latest-scores.json` 的 SHA-256 为 `a95f5b28eea2eeceab7b50d07e08412a7775524524da8e1946847c9eafc1f112`。
