# Runtime Corrector

[中文](README.md) · [Documentation](docs/README.md) · [Configuration](#configuration)

Runtime Corrector checks artifacts, source-bound requirements and completion evidence while a host agent works. It returns confirmed deviations to that agent and does not apply patches to business files itself. Version 1 provides rules, schemas, workflow edges and isolated semantic review. Opt-in version 2 adds Ground Truth, Skill monitoring and bounded Stop correction.

The default Claude, CodeAgent and OpenClaw / MatrixAssistant Stop paths share one reviewer session for scope selection, item checks and optional file-quality review. It reads original workspace and external files on demand, without copying the repository. Git diffs, host edits, plans, checklists and notes help organize the investigation; original-read receipts, evidence ownership and freshness still govern acceptance. See the [Stop guide](docs/stop-task-review.md).

## Install

```sh
npm run build:plugins
claude --plugin-dir ./dist/runtime-corrector-claude
```

Install `dist/runtime-corrector-codeagent` with CodeAgent's plugin installer. For OpenClaw use `openclaw plugins install ./dist/runtime-corrector-openclaw`; MatrixAssistant requires its bundled CLI and the configuration step in the [host guide](docs/openclaw.md).

`npm run build:plugin` builds the default OpenClaw artifact. Select another host with `npm run build:plugin -- --host claude`. The source checkout is not an installable plugin root.

Claude/CodeAgent CLI and hooks require **Node.js >= 18** on Windows, Linux and macOS. Build-time adapters select `.claude-plugin` / `CLAUDE_PLUGIN_ROOT` or `.cac-plugin` / `CODEAGENT3_PLUGIN_ROOT`. Roots are canonicalized and checked before use. OpenClaw supports exactly `2026.7.1-2` and `2026.10.3`, with different Node requirements and continuation limits described in the host guide. All three runtime artifacts use only Node.js builtins and exclude the old Stop workers, TypeBox and their dependency metadata. Installation needs no npm dependency download. Legacy workers remain available only for explicit repository development comparisons.

## Start

Run `/runtime-corrector:init` in the project, or call the OpenClaw `runtime_corrector` tool with `{"command":"init"}` after reliable project selection. OpenClaw automatic mode requires an existing valid project configuration; initialize it with the packaged CLI first if necessary. Initialization preserves existing policies and leaves generic stages disabled. Declare real artifacts and enable the intended stages.

```sh
node <plugin>/scripts/cli.mjs validate --cwd <project> --format json
node <plugin>/scripts/cli.mjs check docs/requirements.md --cwd <project> --format json
```

The CLI performs deterministic checks and returns pending semantic work. Host hooks launch isolated reviews. Copy the [minimal project](examples/simple-project/) or [Stop configuration](examples/stop-metric-switches/.runtime-corrector/config.yaml) for a starting point.

## Configuration

The project YAML controls what RC checks and when MatrixAssistant (MA) starts the current turn. The Gateway JSON controls how private RC agents queue. You can adjust the two independently.

### Project configuration

Edit `.runtime-corrector/config.yaml` from the project root. Initialize the project first if needed. Merge the fields you need into the existing file and keep the project's rules.

- `enabled` controls correction for the whole project. `sessionDefaults.enabled` supplies the initial setting for newly registered sessions. In MA or OpenClaw, use `/rc-session on`, `/rc-session off`, and `/rc-session status` for an existing session.
- `enabledStages`, `artifacts`, and `stopCorrection` select the stages, artifact types, and Stop review scope. Use `stopCorrection.metrics` to toggle individual review metrics.
- `reviewers.defaults` and `reviewers.<role>` configure reviewer models, time limits, and output budgets. Role settings take precedence over reviewer defaults. See the [project configuration reference](docs/configuration.md) for all fields.

#### Requirement clarification and blocking startup

Merge the following fragment into a v2 project configuration to make MA wait for the current brief before sending its first business model request. Frame generation also requires user message recording. The example enables recording with `stopCorrection.originalRequirementsBasis`. You can also use `artifactCorrection.originalRequirementsEnabled`.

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

- `requirementFrame.enabled` controls frame generation and defaults to `false` when omitted.
- `requirementFrame.blocking` defaults to `false`. MA starts as usual while RC prepares the frame in the background. With `true`, MA waits for proposals, review, selection, and the frame write when it accepts a new user turn.
- `requirementFrame.inject` defaults to `true`. With blocking enabled, the first business model request includes a brief generated from that turn's input. With blocking off, a brief can still be delivered at turn start or with a tool result. With blocking on and injection off, MA waits for frame settlement and sends the original request. An administrator can initialize the host's prompt injection permission with `/rc-setup`.
- `requirementFrame.timeoutMs` is the total preparation budget in milliseconds. The default is `600000` (10 minutes). Queueing and cooldown count toward the budget. A shorter host hook deadline takes precedence.
- `requirementFrame.proposers` sets the number of code proposers. Use `1` through `3`, with `3` as the default. `requirementFrame.review` defaults to `true` and includes a matching frame in Stop review. `requirementFrame.checks` defaults to `false`. Enabling it adds project rule and verification checks for the enabled Stop metrics.

MA shows preparation progress in the chat while the turn waits. If preparation times out, fails, or produces no publishable brief, MA reports the reason and continues with the original request. Cancelling the turn ends both the wait and preparation.

The initialization template explicitly enables frame generation and checks and sets `requirementFrame.timeoutMs` to `1200000` (20 minutes). Set `reviewers.requirementFrame.model` to choose a model for this work. Otherwise it uses the reviewer default. An automatic correction run uses the original requirements, confirmed clarifications, and the current deviation. A separately submitted follow-up starts preparation for a new user turn. See the [requirement frame reference](docs/configuration.md#需求框架).

### Gateway configuration

Edit the `openclaw.json` read by the current Gateway. The default is `.openclaw/openclaw.json` under the user's home directory. Use `OPENCLAW_CONFIG_PATH` if it is set. If only `OPENCLAW_STATE_DIR` is set, edit `openclaw.json` in that state directory. For MA, use the configuration for its bundled Gateway.

Merge these values into `plugins.entries.runtime-corrector.config`, then restart that Gateway. This example runs private RC agents one at a time with a minimum interval of one second between runs.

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

- `agentConcurrency` caps concurrent private RC agents in one Gateway. It accepts integers from `1` through `32`. Requirement clarification, baseline extraction, and Stop reviewers share the slots. Set it to `1` for serial execution. Omitting it keeps each stage's existing scheduling rules.
- `agentCooldownMs` applies when `agentConcurrency` is `1`. It accepts integer milliseconds from `0` through `2147483647` and defaults to `0`. The cooldown starts when the previous native run settles. The first agent can start immediately.
- `stopReviewConcurrency` caps the number of sessions that can enter background Stop review. It accepts integers from `1` through `32` and defaults to `3`. Stop reviewers also use the shared private agent slots.
- `privateAgent` selects the RC private agent backend. The MA market package defaults to headless Claude Code with RC-preauthorized tools. `reviewerModel` selects a host `provider/model` for the native backend. `reviewerTimeoutMs`, `hookTimeoutMs`, and `businessRunTimeoutMs` set the reviewer limit, the RC review and reply-wait budget, and the business correction execution limit in milliseconds.
- `approvals.mode` and `approvals.confirmationTimeoutMs` set the default mode and confirmation wait for the native private agent backend. [Host guide](docs/openclaw.md)

A private RC agent holds its slot from admission until its native run settles. The slots remain available to private RC work while MA waits. Each Gateway schedules independently. To keep RC serial while letting MA start as usual, set the project's `requirementFrame.blocking` to `false`. See [concurrency and cooldown](docs/openclaw.md#rc-agent-并行度).

## Example: enable correction for coding, disable it for review

A **project** is a code folder. A **Session** is one conversation. Suppose Session A writes Python quicksort and Session B only reviews the code in the same project.

**Step 1: allow RC in this project.** Initialize the project first. Keep its existing rules and set these fields in `.runtime-corrector/config.yaml`:

```yaml
# Allow correction in this project
enabled: true

# Start newly registered Sessions with correction OFF
sessionDefaults:
  enabled: false
```

Root `enabled` controls the whole project. `sessionDefaults.enabled` only supplies the initial choice for a Session not yet registered; it does not overwrite saved choices. Both fields default to `true` when omitted.

**Step 2: in Session A, send:**

```text
/rc-session on
```

A can now use the project's configured correction features. Individual artifact, Skill and Stop settings still apply.

**Step 3: in Session B, send:**

```text
/rc-session off
```

B keeps working without RC reviewing it. A is unaffected.

**Step 4: check each Session:**

```text
/rc-session status
```

Read these three fields first:

- `requestedEnabled`: the Session's chosen setting.
- `effectiveEnabled`: whether RC is actually allowed now; use this for the UI switch.
- `reason`: why it is OFF. `null` means no blocking reason; `RC_PROJECT_DISABLED` means the project is OFF.

To pause correction for both Sessions, set root `enabled` to `false`. Set it back to `true` to restore A ON and B OFF. File changes are observed at the next message, status query or other checkpoint. Choices persist in `.runtime-corrector/sessions.local.yaml` across restarts.

## Example: add a Session correction button to the host UI

The **host** is MatrixAssistant / OpenClaw. Host developers use these two methods; users can use the commands above.

**Step 1: read the current Session identity from the host.** These values are examples:

```js
const target = {
  sessionKey: "agent:main:coding",
  sessionId: "instance-a",
};
```

- `sessionKey`: which conversation to control.
- `sessionId`: its current instance ID; read it again after a reset.

**Step 2: read the current state.** `gateway` is the host's existing authenticated connection:

```js
const status = await gateway.request("runtime-corrector.session.get", target);
// Display status.effectiveEnabled.
```

**Step 3: save ON when the user chooses ON:**

```js
const saved = await gateway.request("runtime-corrector.session.set", {
  ...target,
  enabled: true,
});
// Display saved.effectiveEnabled and explain any saved.reason.
```

`enabled: true` means ON; use `false` for OFF. Show errors when a call fails instead of treating it as saved. The project master switch is edited in configuration; it has no dedicated RPC method.

The methods are registered in `lib/openclaw/session-control.mjs`, loaded by `lib/openclaw/entry.mjs`. See the [step-by-step guide](docs/session-control.md) for complete responses, field meanings, permissions and manual file-check examples.

Default Stop metrics are M08, M09, M12, M13, M15 and M16. File-quality review is off by default. Session and flow budgets each allow three actual correction starts. ALLOW means the host may stop; it does not certify PASS. Missing evidence, cancellation, expiry and checker failures retain their distinct states.

See [configuration](docs/configuration.md), [interfaces](docs/interfaces.md), [operation and trust boundaries](docs/how-it-works.md), [Stop review](docs/stop-task-review.md), and [quick start](docs/tutorial.md). Native Stop continuation and real-model end-to-end behavior have the limits stated in the host guide; offline tests do not establish model accuracy.

For MatrixAssistant, `until_pass` now schedules independent reviews after each host run ends. A separate RC control page manages pending tasks per session without modifying the native frontend. See [the multi-session design and control page](docs/until-pass-dispatch.md).
