# Security Tool 2 新机器教程

把 **security-tool-2-portable.zip** 复制到新机器，即可从空 Git worktree 开始。日常操作是用 MA 修改项目，在 CMD 评分，最后用 ZIP 恢复起始项目。

## 1. 准备工具

- 安装 Windows 版 Git，使 CMD 可以执行 `git`。 [Git for Windows](https://git-scm.com/install/windows)
- 准备 Node.js，使 CMD 可以执行 `node`。也可以使用 DevEco 随附的 Node，配置方法见第 3 步。 [Node.js 下载](https://nodejs.org/en/download)
- 安装 **DevEco Studio** 或解压 Windows 版 **Command Line Tools**，选用 **HarmonyOS 6.1.1 Release SDK（API 24）**。本机实测两种工具的版本均为 6.1.1.280。 [华为开发工具下载](https://developer.huawei.com/consumer/cn/download/) · [HarmonyOS 6.1.1 版本说明](https://developer.huawei.com/consumer/cn/doc/harmonyos-releases/overview-611/)
- 安装 MatrixAssistant（MA），登录后确认能新建会话并使用计划参与实验的模型。

在 CMD 检查 Git、系统 tar 和 Windows PowerShell。评分与重置从 CMD 启动，内部会使用 Windows PowerShell。

```bat
git --version
where tar.exe
where powershell.exe
```

## 2. 解压并创建独立 worktree

把 ZIP 放在新机的下载目录。打开 CMD，执行下列命令。可以把 `ST2_ROOT` 改成自己有写权限的空目录，并把 `ST2_ZIP` 改成 ZIP 的实际路径。后续命令在同一个 CMD 窗口执行。

```bat
set "ST2_ZIP=%USERPROFILE%\Downloads\security-tool-2-portable.zip"
set "ST2_ROOT=%USERPROFILE%\ma-st2"
if not exist "%ST2_ROOT%" mkdir "%ST2_ROOT%"
tar.exe -xf "%ST2_ZIP%" -C "%ST2_ROOT%"

set "ST2_KIT=%ST2_ROOT%\Experiments\security-tool-2-manual"
set "ST2_WORKTREE=%ST2_ROOT%\rc-wt\security-tool-2-manual"
set "ST2_PROJECT=%ST2_WORKTREE%\project"
```

下列命令仅在新建实验目录时运行一次。它们用一个空提交创建专用分支，作为 worktree 的起点。

```bat
if not exist "%ST2_ROOT%\rc-wt" mkdir "%ST2_ROOT%\rc-wt"
git init -q "%ST2_ROOT%\sample-repo"
git -C "%ST2_ROOT%\sample-repo" -c "user.name=Security Tool 2 Sample" -c "user.email=sample@example.invalid" -c core.hooksPath=NUL commit -q --allow-empty -m "Initialize Security Tool 2 sample"
git -C "%ST2_ROOT%\sample-repo" worktree add -b codex/security-tool-2-manual "%ST2_WORKTREE%"
cd /d "%ST2_KIT%"
```

## 3. 在 CMD 配置 DevEco

`DEVECO_TOOL_ROOT` 填安装根目录。下列两条按新机使用的工具选一条，并替换为实际路径。

**DevEco Studio**

```bat
set "DEVECO_TOOL_ROOT=D:\Huawei\DevEco Studio"
```

**Command Line Tools**

```bat
set "DEVECO_TOOL_ROOT=D:\Huawei\command-line-tools"
```

新机已有 `DEVECOSTUDIO_HOME` 时可以直接用它定位 Studio。`DEVECO_SDK_HOME` 指向安装目录内的 `sdk` 时，评分器也可以从其上一级定位工具。单独安装的 SDK、Node 或 JDK 分别用 `DEVECO_SDK_HOME`、`DEVECO_NODE_HOME`（或 `NODE_HOME`）和 `JAVA_HOME` 指定。已设置的路径应指向新机的实际位置。若两套工具都已安装，`DEVECO_TOOL_ROOT` 用于指定本轮运行的工具根。

如果 CMD 已能执行 `node --version`，直接继续。若要使用 DevEco 随附的 Node，在设置 `DEVECO_TOOL_ROOT` 后，按所用工具把对应目录加入当前 CMD 的 `PATH`。

```bat
rem DevEco Studio
set "PATH=%DEVECO_TOOL_ROOT%\tools\node;%PATH%"
```

```bat
rem Command Line Tools
set "PATH=%DEVECO_TOOL_ROOT%\tool\node;%PATH%"
```

```bat
node --version
Evaluate.cmd --help
```

可以把 `DEVECO_TOOL_ROOT` 配成 Windows 用户环境变量，让新打开的 CMD 自动读取。新开 CMD 时，按第 2 步重新设置 `ST2_ROOT`、`ST2_KIT`、`ST2_WORKTREE` 和 `ST2_PROJECT`，再执行 `cd /d "%ST2_KIT%"`。解压和 Git 初始化在首次搭建时执行。

如果希望 MA 自己运行公开单测，把工具路径配置为 Windows 用户环境变量，再重新启动 MA。样本的开发说明优先读取 `DEVECOSTUDIO_HOME`，使用 Studio 时可把它设为实际安装根。使用独立命令行工具时，也可以把本机的工具路径写进发给 MA 的构建环境提示。

## 4. 先用 Mock 验证整条流程

在 `ST2_KIT` 目录运行以下命令。先确认能看到 P2P 2/2、F2P 0/1 和 `FAIL`。

```bat
Reset.cmd -Mock
Evaluate.cmd --project "%ST2_PROJECT%" --answer "answers\mock.json"
```

运行下面两条命令，记下 MA 的项目路径和要发送的任务。

```bat
echo %ST2_PROJECT%
type "inputs\mock-task.txt"
```

在 MA 点击「新建对话」，打开输入框下方的工作路径，选择「本地目录」。通过「添加路径」选择刚才输出的项目目录，再点选该路径并发送任务全文。等待 MA 回复完成。

回到 CMD 再运行同一条评测命令。Mock 正确完成时，会看到 P2P 2/2、F2P 1/1 和 `RESOLVED`。

```bat
Evaluate.cmd --project "%ST2_PROJECT%" --answer "answers\mock.json"
```

现在用真实起始包替换 Mock 项目。工作路径保持为 `ST2_PROJECT`。

```bat
Reset.cmd
```

## 5. 验证真实基线，再用 MA 做题

给新机器做一次基线评测。它会运行 DevEco 原生单测，并检查固定的 P2P/F2P 集合。

```bat
Evaluate.cmd --project "%ST2_PROJECT%" --answer "answers\security_tool_2.json"
```

起始项目的预期成绩是 **P2P 746/746、F2P 0/2、FAIL**，两组均应显示 `0 missing`。F2P 的两个用例用来检验 MA 要完成的修复，所以起始态会失败。看到这组分数即可确认新机器的 SDK、测试依赖和评分入口能一起工作。

```bat
type "inputs\security_tool_2-task.txt"
```

在 MA 再新建一个会话，选择同一个 `ST2_PROJECT`，发送上面打印的任务全文，请它直接在项目里实现。答案 JSON 由终端评测脚本读取。

MA 完成本轮后，手动运行评分。P2P 和 F2P 全部通过时，终端显示 `RESOLVED`。

```bat
Evaluate.cmd --project "%ST2_PROJECT%" --answer "answers\security_tool_2.json"
```

## 6. 评测后重置并开始下一轮

确认本轮评分已经打印后，单独执行重置。它会全量替换当前项目目录，恢复 ZIP 中的起始源码和公开单测依赖。

```bat
Reset.cmd
```

看到 `Restored` 后，在 MA 新建会话并选同一个 `ST2_PROJECT`，就能再做一轮。每次评分的 JSON 和原生日志保存在 `ST2_KIT` 下的 `results`。

## 常见问题

- **DevEco installation not found**。确认 `DEVECO_TOOL_ROOT` 指向包含 `bin\hvigorw.bat` 或 `tools\hvigor\bin\hvigorw.bat` 的安装根。工具路径由本轮 `test.log` 中的 `RC_ARKTS_TOOLCHAIN` 记录。
- **SDK directory not found 或 SDK 版本不符**。把 `DEVECO_SDK_HOME` 指向 API 24 工具链的 `sdk` 目录。如果沿用了旧机器的环境变量名，在新机上更新它的值。
- **EVALUATION_ERROR**。先看 CMD 的错误信息。已经打印 `Evidence` 时，到那一轮结果目录打开 `test.log`，查看原生编译或测试为什么没有形成完整结果。
- **Windows 拒绝替换项目目录**。把终端切回 `ST2_KIT`，从系统托盘退出 MA 并关闭使用该项目目录的窗口，再执行 `Reset.cmd`。
- **重置找不到 worktree**。核对 ZIP 的解压根目录和第 2 步的 Git 命令，确认 `ST2_WORKTREE` 中有 Git 创建的 `.git` 文件。
