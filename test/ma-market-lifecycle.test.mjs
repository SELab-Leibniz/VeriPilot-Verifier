import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { before, after } from "node:test";
import { buildMAPackage } from "../lib/ma-package-builder.mjs";
import { createStopCorrectionStore } from "../lib/runtime-v2/stop-correction-store.mjs";
import { baseConfig, marketFixture, waitFor } from "./support/ma-market-fixture.mjs";

const sourceRoot = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const inheritedPaths = Object.fromEntries(["OPENCLAW_CONFIG_PATH", "OPENCLAW_STATE_DIR"].map(name => [name, process.env[name]]));
let output, artifact;
before(async () => {
  // This test file runs in Node's isolated test process. Never inherit a path
  // that could redirect a fake-home lifecycle operation to the real user.
  for (const name of Object.keys(inheritedPaths)) delete process.env[name];
  output = await fs.mkdtemp(path.join(os.tmpdir(), "rc-ma-lifecycle-"));
  artifact = (await buildMAPackage({ sourceRoot, outputRoot: output })).directory;
});
after(async () => {
  await fs.rm(output, { recursive: true, force: true });
  for (const [name, value] of Object.entries(inheritedPaths)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});

test("enable configures discovery, permissions and only the main public tool; repeated enable is idempotent", async t => {
  const base = baseConfig(), f = await marketFixture(t, artifact, base);
  const result = await f.plugin.activate(f.api, f.init);
  assert.equal(result.status, "active", result.error); assert.equal(result.restartRequired, true);
  assert.equal(result.packageName, "runtime-corrector"); assert.equal(result.pluginId, result.packageName);
  await f.writeMarker(true);
  const config = await f.readConfig(), entry = config.plugins.entries["runtime-corrector"];
  assert.deepEqual(config.tools, base.tools); assert.deepEqual(config.plugins.entries.existing, base.plugins.entries.existing);
  assert.deepEqual(config.untouched, base.untouched);
  assert.deepEqual(config.plugins.allow, ["existing", "runtime-corrector"]);
  assert.equal(config.plugins.load, undefined);
  assert.deepEqual(entry.hooks, { allowConversationAccess: true, allowPromptInjection: true });
  assert.equal(entry.config.reviewerModel, "test/reviewer");
  assert.deepEqual(config.agents.list[0].tools.alsoAllow, ["browser", "runtime_corrector"]);
  const before = await fs.readFile(f.configPath, "utf8"), files = await fs.readdir(path.dirname(f.configPath));
  assert.equal((await f.plugin.activate(f.api, f.init)).changed, false);
  assert.equal(await fs.readFile(f.configPath, "utf8"), before);
  assert.deepEqual(await fs.readdir(path.dirname(f.configPath)), files);
  const backups = path.join(path.dirname(f.statePath), "config-backups");
  const [backup] = await fs.readdir(backups);
  assert.match(backup, /^openclaw\.json-[0-9a-f-]+\.bak$/u);
  assert.equal(files.includes("runtime-corrector-ma"), false);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(backups, backup))), base);
  await f.disable(); assert.deepEqual(await f.readConfig(), base);
});

test("unrestricted plugin allowlists remain unrestricted and implicit main-agent scaffolding is removed on disable", async t => {
  for (const allow of [undefined, []]) {
    const base = { agents: { defaults: { model: { primary: "test/reviewer" } } } };
    if (allow) base.plugins = { allow };
    const f = await marketFixture(t, artifact, base);
    assert.equal((await f.plugin.activate(f.api, f.init)).status, "active"); await f.writeMarker(true);
    assert.deepEqual((await f.readConfig()).plugins.allow, allow);
    await f.disable(); assert.deepEqual(await f.readConfig(), base);
  }
});

test("MA installation never adds context bypasses or takes ownership of existing rules", async t => {
  for (const [name, entry] of [
    ["absent config", { enabled: true }],
    ["absent patterns", { config: { existing: "keep" } }],
    ["empty patterns", { config: { bypassSessionPatterns: [] } }],
    ["custom patterns", { config: { existing: "keep", bypassSessionPatterns: ["agent:main:personal:*"] } }],
    ["existing RC pattern", { config: { bypassSessionPatterns: ["agent:main:personal:*", "agent:*:runtime-corrector:**"] } }],
    ["malformed foreign setting", { config: { bypassSessionPatterns: "invalid" } }],
  ]) await t.test(name, async t => {
    const base = baseConfig(); base.plugins.entries["matrix-context-controller"] = entry;
    const f = await marketFixture(t, artifact, base);
    for (let cycle = 0; cycle < 2; cycle++) {
      const result = await f.plugin.activate(f.api, f.init);
      assert.equal(result.status, "active", result.error); await f.writeMarker(true);
      assert.deepEqual((await f.readConfig()).plugins.entries["matrix-context-controller"], entry);
      assert.equal((await f.readState()).bypassAdded, false);
      assert.equal((await f.plugin.activate(f.api, f.init)).changed, false);
      assert.deepEqual((await f.readConfig()).plugins.entries["matrix-context-controller"], entry);
      await f.disable(); assert.deepEqual(await f.readConfig(), base);
    }
  });
});

test("upgrade retains cleanup ownership only for bypasses added by older installers", async t => {
  const base = baseConfig();
  base.plugins.entries["matrix-context-controller"] = { enabled: true, config: { bypassSessionPatterns: ["agent:main:personal:*"] } };
  const f = await marketFixture(t, artifact, base);
  assert.equal((await f.plugin.activate(f.api, f.init)).status, "active"); await f.writeMarker(true);
  // Simulate an active installation created by a release that injected the rule.
  const config = await f.readConfig(), state = await f.readState();
  config.plugins.entries["matrix-context-controller"].config.bypassSessionPatterns.push("agent:*:runtime-corrector:**");
  Object.assign(state, { bypassAdded: true, bypassConfigWasMissing: false, bypassWasMissing: false });
  await fs.writeFile(f.configPath, JSON.stringify(config));
  await fs.writeFile(f.statePath, JSON.stringify(state));
  assert.equal((await f.plugin.activate(f.api, f.init)).changed, false);
  assert.equal((await f.readState()).bypassAdded, true);
  await f.disable(); assert.deepEqual(await f.readConfig(), base);
  assert.equal((await f.plugin.activate(f.api, f.init)).status, "active"); await f.writeMarker(true);
  assert.deepEqual((await f.readConfig()).plugins.entries["matrix-context-controller"], base.plugins.entries["matrix-context-controller"]);
  assert.equal((await f.readState()).bypassAdded, false);
  await f.disable(); assert.deepEqual(await f.readConfig(), base);
});

test("strict agent allow, explicit deny and existing RC parameters survive an enable-disable round trip", async t => {
  const base = baseConfig();
  base.agents.list[0].tools = { allow: ["read"], deny: ["runtime_*"] };
  base.agents.list.push({ id: "other", tools: { alsoAllow: ["read"], deny: ["runtime_corrector"] } });
  base.plugins.enabled = false;
  base.plugins.deny = ["runtime-corrector"];
  base.plugins.entries["runtime-corrector"] = { enabled: false, config: { reviewerModel: "custom/model", hookTimeoutMs: 600000 } };
  const f = await marketFixture(t, artifact, base), result = await f.plugin.activate(f.api, f.init);
  assert.equal(result.status, "active", result.error); await f.writeMarker(true);
  const config = await f.readConfig();
  assert.deepEqual(config.agents.list[0].tools, { allow: ["read", "runtime_corrector"], deny: ["runtime_*"] });
  assert.deepEqual(config.agents.list[1], base.agents.list[1]);
  assert.deepEqual(config.plugins.entries["runtime-corrector"].config, base.plugins.entries["runtime-corrector"].config);
  assert(result.warnings.some(warning => warning.includes("阻止 RC")));
  await f.disable();
  const disabled = structuredClone(base);
  delete disabled.plugins.entries["runtime-corrector"];
  assert.deepEqual(await f.readConfig(), disabled);
  assert.deepEqual((await f.readState()).savedEntry.config, base.plugins.entries["runtime-corrector"].config);
});

test("ordinary MA host unload/reload preserves enabled config and its installation marker", async t => {
  const f = await marketFixture(t, artifact);
  assert.equal((await f.plugin.activate(f.api, f.init)).status, "active"); await f.writeMarker(true);
  const before = await fs.readFile(f.configPath, "utf8");
  assert.equal((await f.plugin.deactivate(f.api, f.init)).pending, true);
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(await fs.readFile(f.configPath, "utf8"), before);
  assert.equal((await f.readState()).active, true);
  assert.equal(JSON.parse(await fs.readFile(f.markerPath)).enabled, true);
  await f.disable();
});

test("disable follows the host's committed switch, preserves unrelated edits and restores cached RC settings on re-enable", async t => {
  const f = await marketFixture(t, artifact);
  await f.plugin.activate(f.api, f.init); await f.writeMarker(true);
  const config = await f.readConfig();
  config.plugins.entries["runtime-corrector"].config.reviewerModel = "changed/reviewer";
  config.untouched.added = "after install";
  config.agents.list[0].tools.alsoAllow.push("user_added_tool");
  await fs.writeFile(f.configPath, JSON.stringify(config));
  await f.disable();
  const disabled = await f.readConfig();
  assert.equal(disabled.plugins.entries["runtime-corrector"], undefined);
  assert.deepEqual(disabled.agents.list[0].tools.alsoAllow, ["browser", "user_added_tool"]);
  assert.equal(disabled.untouched.added, "after install");
  assert.equal((await f.readState()).savedEntry.config.reviewerModel, "changed/reviewer");
  assert.equal((await f.plugin.activate(f.api, f.init)).status, "active");
  assert.equal((await f.readConfig()).plugins.entries["runtime-corrector"].config.reviewerModel, "changed/reviewer");
  await f.writeMarker(true); await f.disable();
  await stripMarker(f);
  await fs.rm(f.pluginDir, { recursive: true, force: true });
  assert.equal(JSON.stringify(await f.readConfig()).includes(f.payload.replaceAll("\\", "/")), false);
  await waitFor(() => missing(path.dirname(f.statePath)));
});

function missing(file) {
  return fs.lstat(file).then(() => false, error => {
    if (error.code === "ENOENT") return true;
    throw error;
  });
}

function stripMarker(f) {
  return fs.writeFile(f.markerPath, JSON.stringify({ pluginId: f.init.pluginId, version: f.init.version }));
}

test("a superseded package cannot tear down the active extension configuration", async t => {
  const base = baseConfig(), f = await marketFixture(t, artifact, base);
  await f.plugin.activate(f.api, f.init); await f.writeMarker(true);
  await f.plugin.deactivate(f.api, f.init);
  const newDir = path.join(path.dirname(f.pluginDir), "runtime-corrector-9.9.9");
  await fs.cp(artifact, newDir, { recursive: true });
  const next = require(path.join(newDir, "index.js")), init = { ...f.init, pluginDir: newDir, version: "9.9.9" };
  assert.equal((await next.activate(f.api, init)).status, "active");
  await fs.writeFile(path.join(newDir, "install-complete.json"), '{"enabled":true}');
  await fs.rm(f.pluginDir, { recursive: true });
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal((await f.readConfig()).plugins.load, undefined);
  assert.equal((await f.readState()).owner, await fs.realpath(newDir));
  await fs.writeFile(path.join(newDir, "install-complete.json"), '{"enabled":false}');
  assert.equal((await next.deactivate(f.api, init)).status, "inactive");
  assert.deepEqual(await f.readConfig(), base);
});

test("upgrade reuses legacy installation state, removes its load path and preserves unrelated paths", async t => {
  for (const unrelated of [[], ["~/other-extension"]]) {
    const base = baseConfig();
    if (unrelated.length) base.plugins.load = { paths: unrelated };
    const f = await marketFixture(t, artifact, base, { legacyCache: true });
    const currentCache = path.join(path.dirname(f.configPath), "runtime-corrector");
    await fs.mkdir(path.join(currentCache, "cli-commands"), { recursive: true });
    assert.equal((await f.plugin.activate(f.api, f.init)).status, "active");
    const config = await f.readConfig(), state = await f.readState();
    const oldOwner = path.join(f.home, ".matrixassistant", "plugins", "runtime-corrector-1.9.1");
    state.owner = oldOwner;
    state.payload = path.join(oldOwner, "payload", "runtime-corrector");
    if (!unrelated.length) state.created.push(["plugins", "load"], ["plugins", "load", "paths"]);
    const oldPath = "~/" + path.relative(f.home, state.payload).replaceAll("\\", "/");
    config.plugins.load = { paths: [...unrelated, oldPath, f.pluginDir] };
    await fs.writeFile(f.configPath, JSON.stringify(config));
    await fs.writeFile(f.statePath, JSON.stringify(state));
    assert.equal((await f.plugin.activate(f.api, f.init)).status, "active");
    await f.writeMarker(true);
    assert.deepEqual((await f.readConfig()).plugins.load, base.plugins.load);
    assert.equal((await f.readState()).payload, await fs.realpath(f.pluginDir));
    await assert.rejects(fs.access(path.join(currentCache, "state.json")), { code: "ENOENT" });
    await f.disable();
    assert.deepEqual(await f.readConfig(), base);
  }
});

test("MA entry enables the preauthorized private backend only after a valid install marker", async t => {
  const f = await marketFixture(t, artifact);
  const entry = (await import(pathToFileURL(path.join(f.payload, "ma-entry.mjs")))).default;
  assert.equal(entry.id, "runtime-corrector");
  assert.doesNotThrow(() => entry.register({}));
  await f.writeMarker(true);
  assert.throws(() => entry.register({ runtime: { version: "unsupported" } }), /requires OpenClaw/u);
  const hooks = new Map(), commands = new Map(), services = new Map();
  const api = { id: "runtime-corrector", rootDir: f.payload, config: {}, pluginConfig: {}, logger: f.api.logger,
    runtime: { version: "2026.7.1-2", state: { resolveStateDir: () => path.dirname(f.configPath) },
      agent: { runEmbeddedAgent: async () => ({ payloads: [] }) } },
    on: (name, handler) => hooks.set(name, handler), registerTool() {}, registerGatewayMethod() {},
    registerAgentToolResultMiddleware() {}, registerCommand: command => commands.set(command.name, command), registerHttpRoute() {}, registerCli() {},
    registerService: service => services.set(service.id, service),
  };
  entry.register(api);
  assert(hooks.has("before_tool_call")); assert(hooks.has("agent_end")); assert(commands.has("rc-setup"));
  assert.equal(commands.has("rc-mode"), false);
  assert.equal(services.has("runtime-corrector-approvals"), false);
  await hooks.get("gateway_stop")();
  await fs.writeFile(f.markerPath, "invalid"); assert.doesNotThrow(() => entry.register({}));
  await fs.unlink(f.markerPath); assert.doesNotThrow(() => entry.register({}));
});

test("invalid configuration, missing default model and mismatched package location report errors without config changes", async t => {
  for (const base of [{}, { agents: { defaults: { model: "test/reviewer" } }, plugins: { load: { paths: "invalid" } } },
    { agents: { defaults: { model: "test/reviewer" } }, plugins: { entries: { "runtime-corrector": { config: [] } } } }]) {
    const f = await marketFixture(t, artifact, base), before = await fs.readFile(f.configPath, "utf8");
    assert.equal(typeof (await f.plugin.activate(f.api, f.init)).error, "string");
    assert.equal(await fs.readFile(f.configPath, "utf8"), before);
  }
  const f = await marketFixture(t, artifact);
  const errors = [], api = { logger: { error: message => errors.push(message) } };
  const wrongId = await f.plugin.activate(api, { ...f.init, pluginId: "runtime-corrector-ma" });
  assert.match(wrongId.error, /market ID runtime-corrector/u);
  assert.deepEqual(errors, ["[runtime-corrector] activate: " + wrongId.error]);
  assert.match((await f.plugin.activate(f.api, { ...f.init, pluginDir: f.home })).error, /pluginDir/u);
  await fs.writeFile(f.configPath, "{broken");
  assert.equal(typeof (await f.plugin.activate(f.api, f.init)).error, "string");
  assert.equal(await fs.readFile(f.configPath, "utf8"), "{broken");
});

test("BOM config is accepted and a conflicting manually registered RC stays untouched", async t => {
  const f = await marketFixture(t, artifact), base = await fs.readFile(f.configPath, "utf8");
  await fs.writeFile(f.configPath, "\uFEFF" + base);
  assert.equal((await f.plugin.activate(f.api, f.init)).status, "active"); await f.writeMarker(true); await f.disable();
  const other = path.join(f.home, "manual-rc"); await fs.mkdir(other);
  await fs.writeFile(path.join(other, "openclaw.plugin.json"), '{"id":"runtime-corrector"}');
  const config = await f.readConfig(); config.plugins.load = { paths: [other] };
  const original = JSON.stringify(config); await fs.writeFile(f.configPath, original);
  assert.match((await f.plugin.activate(f.api, f.init)).error, /Another RC installation/u);
  assert.equal(await fs.readFile(f.configPath, "utf8"), original);
  delete config.plugins.load;
  const withoutExplicitPath = JSON.stringify(config);
  await fs.writeFile(f.configPath, withoutExplicitPath);
  const standalone = path.join(path.dirname(f.pluginDir), "runtime-corrector");
  await fs.mkdir(standalone);
  const manifest = path.join(standalone, "openclaw.plugin.json");
  await fs.writeFile(manifest, '{"id":"runtime-corrector"}');
  assert.match((await f.plugin.activate(f.api, f.init)).error, /Another RC installation/u);
  assert.equal(await fs.readFile(f.configPath, "utf8"), withoutExplicitPath);
  await fs.access(manifest);
});

test("MA's default directory bootstraps and uninstalls a native RC without altering the host policy", async t => {
  const base = baseConfig();
  base.plugins.deny = ["runtime-corrector"];
  const f = await marketFixture(t, artifact, base, { defaultMarketPath: true });
  const shell = await fs.realpath(f.pluginDir);
  const stateDir = path.dirname(f.configPath);
  const payload = path.join(stateDir, "extensions", "runtime-corrector");
  const resources = path.join(f.root, "host", "resources");
  const cli = path.join(resources, "openclaw", "openclaw.mjs");
  const callsPath = path.join(stateDir, "native-calls.jsonl");
  await fs.mkdir(path.dirname(cli), { recursive: true });
  await fs.writeFile(cli, `
    import assert from "node:assert/strict";
    import { promises as fs } from "node:fs";
    import path from "node:path";
    const state = process.env.OPENCLAW_STATE_DIR;
    const config = process.env.OPENCLAW_CONFIG_PATH;
    const id = "runtime-corrector";
    const payload = path.join(state, "extensions", id);
    const shell = path.join(process.env.OPENCLAW_HOME, ".matrixassistant", "plugins", id);
    const args = process.argv.slice(2);
    assert.equal(path.dirname(config), state);
    assert.notEqual(config, path.join(state, "openclaw.json"));
    assert.equal(args[0], "plugins");
    await fs.appendFile(path.join(state, "native-calls.jsonl"), JSON.stringify(args) + "\\n");
    if (args[1] === "list") {
      assert.equal(args[2], "--json");
      console.log(JSON.stringify({ plugins: [] }));
    } else if (args[1] === "install") {
      assert.equal(path.resolve(args[2]), shell);
      assert.equal(args.length, 3);
      await fs.cp(shell, payload, { recursive: true });
      const draft = JSON.parse(await fs.readFile(config, "utf8"));
      draft.plugins.deny = [];
      draft.plugins.entries[id] = { enabled: true };
      await fs.writeFile(config, JSON.stringify(draft));
    } else {
      assert.deepEqual(args, ["plugins", "uninstall", id, "--force"]);
      await fs.rm(payload, { recursive: true });
    }
  `);
  const previous = Object.getOwnPropertyDescriptor(process, "resourcesPath");
  Object.defineProperty(process, "resourcesPath", { configurable: true, value: resources });
  t.after(() => {
    if (previous) Object.defineProperty(process, "resourcesPath", previous);
    else delete process.resourcesPath;
  });

  const installed = await f.plugin.activate(f.api, f.init);
  assert.equal(installed.status, "active", installed.error);
  assert.equal(installed.pluginRoot, await fs.realpath(payload));
  assert.deepEqual((await f.readConfig()).plugins.deny, base.plugins.deny);
  assert.equal((await f.readConfig()).plugins.entries["runtime-corrector"].enabled, true);
  assert.equal((await f.readConfig()).plugins.load, undefined);
  await f.writeMarker(true);
  assert.equal((await f.plugin.activate(f.api, f.init)).changed, false);

  const { reconcileNativeUninstall } = await import(pathToFileURL(path.join(payload, "installer.mjs")));
  const owner = JSON.parse(await fs.readFile(path.join(payload, "ma-extension-owner.json")));
  assert.equal(await reconcileNativeUninstall(owner, f.home), false);
  await f.disable();
  assert.equal(await reconcileNativeUninstall(owner, f.home), false, "disabled is not uninstalled");
  await fs.writeFile(f.markerPath, JSON.stringify({ pluginId: "runtime-corrector", version: f.init.version }));
  assert.equal(await reconcileNativeUninstall(owner, f.home), true);
  assert.deepEqual(await f.readConfig(), base);
  await assert.rejects(fs.access(payload), { code: "ENOENT" });
  await assert.rejects(fs.access(f.pluginDir), { code: "ENOENT" });
  assert.equal(await missing(path.dirname(f.statePath)), true);
  const calls = (await fs.readFile(callsPath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(calls, [["plugins", "list", "--json"], ["plugins", "install", shell],
    ["plugins", "uninstall", "runtime-corrector", "--force"]]);
});

test("the market fallback leaves a separately installed native RC and the config untouched", async t => {
  const f = await marketFixture(t, artifact, baseConfig(), { defaultMarketPath: true });
  const native = path.join(path.dirname(f.configPath), "extensions", "runtime-corrector");
  await fs.cp(artifact, native, { recursive: true });
  const original = await fs.readFile(f.configPath);
  const rejected = await f.plugin.activate(f.api, f.init);
  assert.match(rejected.error, /Another RC installation/u);
  assert.deepEqual(await fs.readFile(f.configPath), original);
  await fs.access(path.join(native, "openclaw.plugin.json"));
  await assert.rejects(fs.access(path.join(f.pluginDir, "ma-extension-owner.json")), { code: "ENOENT" });
});

test("concurrent config edits during a blocked write are preserved with no applied installation state", async t => {
  const f = await marketFixture(t, artifact), rename = fs.rename;
  const concurrent = JSON.stringify({ ...baseConfig(), concurrent: "preserve" });
  const mock = t.mock.method(fs, "rename", async function (from, to) {
    if (to === f.configPath) {
      await fs.writeFile(to, concurrent);
      throw Object.assign(new Error("reader lock"), { code: "EPERM" });
    }
    return rename.call(this, from, to);
  });
  try { assert.match((await f.plugin.activate(f.api, f.init)).error, /config changed/u); }
  finally { mock.mock.restore(); }
  assert.equal(await fs.readFile(f.configPath, "utf8"), concurrent);
  await assert.rejects(fs.access(f.statePath));
  await assert.rejects(fs.access(path.join(path.dirname(f.statePath), "pending.json")));
});

test("an interrupted state commit is recovered from the prepared config transaction on retry", async t => {
  const f = await marketFixture(t, artifact), rename = fs.rename;
  const mock = t.mock.method(fs, "rename", async function (from, to) {
    if (to === f.statePath) throw Object.assign(new Error("fixture state disk error"), { code: "EIO" });
    return rename.call(this, from, to);
  });
  try { assert.match((await f.plugin.activate(f.api, f.init)).error, /fixture state disk error/u); }
  finally { mock.mock.restore(); }
  await fs.access(path.join(path.dirname(f.statePath), "pending.json"));
  assert.equal((await f.plugin.activate(f.api, f.init)).status, "active"); await f.writeMarker(true);
  assert.equal((await f.readConfig()).plugins.load, undefined);
  await assert.rejects(fs.access(path.join(path.dirname(f.statePath), "pending.json")));
  await f.disable(); assert.deepEqual(await f.readConfig(), baseConfig());
});

test("a live installer lock is not stolen", async t => {
  const f = await marketFixture(t, artifact), cache = path.dirname(f.statePath);
  await fs.mkdir(cache, { recursive: true });
  const lock = path.join(cache, "installer.lock"), contents = JSON.stringify({ pid: process.pid });
  await fs.writeFile(lock, contents);
  const before = await fs.readFile(f.configPath, "utf8");
  assert.match((await f.plugin.activate(f.api, f.init)).error, /Another RC MA setup/u);
  assert.equal(await fs.readFile(lock, "utf8"), contents);
  assert.equal(await fs.readFile(f.configPath, "utf8"), before);
});

test("a terminated MA worker's expired lock can be recovered without narrowing tool or plugin policy", async t => {
  const base = baseConfig(); base.agents.list[0].id = "MAIN";
  base.plugins.entries["matrix-context-controller"] = { enabled: true };
  const f = await marketFixture(t, artifact, base), cache = path.dirname(f.statePath);
  await fs.mkdir(cache, { recursive: true });
  await fs.writeFile(path.join(cache, "installer.lock"), JSON.stringify({ pid: process.pid, expiresAt: Date.now() - 1 }));
  assert.equal((await f.plugin.activate(f.api, f.init)).status, "active"); await f.writeMarker(true);
  assert.deepEqual((await f.readConfig()).agents.list[0].tools.alsoAllow, ["browser", "runtime_corrector"]);
  await f.disable(); assert.deepEqual(await f.readConfig(), base);
});

test("disable removes even a pre-existing RC entry and re-enable restores the user's edited parameters", async t => {
  const base = baseConfig();
  base.plugins.entries["runtime-corrector"] = { enabled: false, config: { reviewerModel: "old/reviewer" } };
  const f = await marketFixture(t, artifact, base);
  await f.plugin.activate(f.api, f.init); await f.writeMarker(true);
  const config = await f.readConfig(); config.plugins.entries["runtime-corrector"].config.reviewerModel = "new/reviewer";
  await fs.writeFile(f.configPath, JSON.stringify(config));
  await f.disable();
  assert.equal((await f.readConfig()).plugins.entries["runtime-corrector"], undefined);
  assert.equal((await f.readState()).savedEntry.config.reviewerModel, "new/reviewer");
  assert.equal((await f.plugin.activate(f.api, f.init)).status, "active");
  assert.equal((await f.readConfig()).plugins.entries["runtime-corrector"].config.reviewerModel, "new/reviewer");
});

test("a delayed market uninstall with a stripped marker cleans RC registrations and preserves user policy", async t => {
  const base = baseConfig();
  base.plugins.entries["runtime-corrector"] = { enabled: false, config: { reviewerModel: "old/reviewer" } };
  base.plugins.allow.push("runtime-corrector", "runtime-corrector-extra");
  base.agents.list[0].tools = { alsoAllow: ["read", "runtime_corrector"] };
  base.agents.list.push({ id: "other", tools: { allow: ["read", "runtime_corrector"], deny: ["runtime_corrector"] } });
  base.agents.list.push({ id: "restricted", tools: { allow: ["runtime_corrector"] } });
  base.tools.alsoAllow.push("runtime_corrector", "runtime_corrector_extra");
  const f = await marketFixture(t, artifact, base);
  assert.equal((await f.plugin.activate(f.api, f.init)).status, "active");
  await f.writeMarker(true);
  assert.equal((await f.plugin.deactivate(f.api, f.init)).pending, true);
  const active = await f.readConfig();
  active.plugins.installs = { "runtime-corrector": { installPath: f.pluginDir }, existing: { installPath: "/other" } };
  active.plugins.load = { paths: [f.pluginDir, "~/other-extension"] };
  await fs.writeFile(f.configPath, JSON.stringify(active));
  // MA may still be looking up the registry after the old 2.5-second deadline.
  await new Promise(resolve => setTimeout(resolve, 2750));
  assert.equal((await f.readConfig()).plugins.entries["runtime-corrector"].enabled, true);
  await fs.writeFile(f.markerPath, JSON.stringify({ pluginId: f.init.pluginId, version: f.init.version }));
  await waitFor(() => missing(path.dirname(f.statePath)));
  const expected = structuredClone(base);
  delete expected.plugins.entries["runtime-corrector"];
  expected.plugins.installs = { existing: { installPath: "/other" } };
  expected.plugins.load = { paths: ["~/other-extension"] };
  expected.plugins.allow = ["existing", "runtime-corrector-extra"];
  expected.tools.alsoAllow = ["browser", "runtime_corrector_extra"];
  expected.agents.list[0].tools.alsoAllow = ["read"];
  expected.agents.list[1].tools.allow = ["read"];
  assert.deepEqual(await f.readConfig(), expected);
});

test("market removal after disable clears remaining references without a second deactivate hook", async t => {
  const base = baseConfig();
  base.tools.alsoAllow.push("runtime_corrector");
  const f = await marketFixture(t, artifact, base);
  assert.equal((await f.plugin.activate(f.api, f.init)).status, "active");
  await f.writeMarker(true);
  await f.disable();
  assert.deepEqual(await f.readConfig(), base);
  await stripMarker(f);
  await fs.rm(f.pluginDir, { recursive: true });
  await waitFor(() => missing(path.dirname(f.statePath)));
  assert.deepEqual(await f.readConfig(), baseConfig());
});

test("a replacement registration owns its configuration when an older market directory disappears", async t => {
  const f = await marketFixture(t, artifact);
  assert.equal((await f.plugin.activate(f.api, f.init)).status, "active");
  await f.writeMarker(true);
  const config = await f.readConfig();
  config.plugins.installs = { "runtime-corrector": { installPath: path.join(f.home, "independent", "runtime-corrector") } };
  config.plugins.entries["runtime-corrector"] = { enabled: true, config: { reviewerModel: "other/reviewer" } };
  await fs.writeFile(f.configPath, JSON.stringify(config));
  await fs.writeFile(f.markerPath, JSON.stringify({ pluginId: f.init.pluginId, version: f.init.version }));
  assert.equal((await f.plugin.deactivate(f.api, f.init)).changed, false);
  assert.deepEqual(await f.readConfig(), config);
});

test("direct market removal without an MA deactivate callback reconciles the live entry", async t => {
  for (const scenario of ["while running", "during shutdown", "marker removed first", "replacement installed"]) await t.test(scenario, async t => {
    const base = baseConfig();
    const f = await marketFixture(t, artifact, base);
    assert.equal((await f.plugin.activate(f.api, f.init)).status, "active");
    // MA skips deactivate when the marker says disabled, even if OpenClaw's entry is still active.
    await f.writeMarker(false);
    t.mock.method(os, "homedir", () => f.home);
    const entry = (await import(pathToFileURL(path.join(f.payload, "ma-entry.mjs")))).default;
    let service;
    entry.register({ registerService(value) { service = value; }, logger: f.api.logger });
    await service.start();
    await service.stop();
    assert.equal((await f.readConfig()).plugins.entries["runtime-corrector"].enabled, true);
    await service.start();
    try {
      if (scenario === "replacement installed") {
        const replacement = path.join(f.home, "independent", "runtime-corrector");
        await fs.cp(artifact, replacement, { recursive: true });
        base.plugins.installs = { "runtime-corrector": { installPath: replacement } };
        base.plugins.entries["runtime-corrector"] = { enabled: true, config: { reviewerModel: "independent/reviewer" } };
        await fs.writeFile(f.configPath, JSON.stringify(base));
      }
      await stripMarker(f);
      if (scenario === "marker removed first") await fs.unlink(f.markerPath);
      else await fs.rm(f.pluginDir, { recursive: true });
      if (scenario === "while running") {
        await waitFor(() => missing(path.dirname(f.statePath)));
      } else await service.stop();
      assert.deepEqual(await f.readConfig(), base);
      assert.equal(await missing(path.dirname(f.statePath)), scenario !== "replacement installed");
    } finally { await service.stop(); }
  });
});

test("market upgrade moves existing Stop ledgers, preserves them on disable, and removes only private data on uninstall", async t => {
  const f = await marketFixture(t, artifact);
  const root = path.dirname(f.configPath), data = path.dirname(f.statePath);
  const legacy = path.join(root, "runtime-corrector-stop-sessions");
  const oldStore = createStopCorrectionStore({ directory: legacy });
  const id = "continued-session";
  await oldStore.initializeSession({ sessionId: id, initialize: { kind: "VERIFIED_HISTORY", evidence: "old run",
    starts: [{ flowId: "flow", executionId: "original-repair", startedAt: 1 }] } });
  const original = await fs.readFile(oldStore.fileFor(id));
  const report = path.join(f.home, "project", ".runtime-correction", "report.md");
  await fs.mkdir(path.dirname(report), { recursive: true });
  await fs.writeFile(report, "delivered");
  const current = path.join(data, "stop-sessions");
  const store = createStopCorrectionStore({ directory: current });
  assert.equal((await f.plugin.activate(f.api, f.init)).status, "active");
  assert.equal(await missing(legacy), true);
  assert.deepEqual(await fs.readFile(store.fileFor(id)), original);
  assert.equal((await store.inspect(id)).used, 1);
  await f.writeMarker(true);
  await f.disable();
  assert.deepEqual(await fs.readFile(store.fileFor(id)), original);
  assert.equal((await f.plugin.activate(f.api, f.init)).status, "active");
  await f.writeMarker(true);
  assert.deepEqual(await fs.readFile(store.fileFor(id)), original);
  await f.plugin.deactivate(f.api, f.init);
  await fs.writeFile(f.markerPath, JSON.stringify({ pluginId: f.init.pluginId, version: f.init.version }));
  await waitFor(() => missing(data));
  assert.deepEqual(await f.readConfig(), baseConfig());
  assert.equal(await fs.readFile(report, "utf8"), "delivered");
});

test("merging a partially moved Stop directory preserves distinct ledgers and refuses conflicting copies", async t => {
  const f = await marketFixture(t, artifact);
  const legacy = path.join(path.dirname(f.configPath), "runtime-corrector-stop-sessions", "sessions");
  const current = path.join(path.dirname(f.statePath), "stop-sessions", "sessions");
  for (const directory of [legacy, current]) await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(legacy, "same.json"), "old");
  await fs.writeFile(path.join(current, "same.json"), "new");
  assert.match((await f.plugin.activate(f.api, f.init)).error, /Conflicting RC Stop session data/u);
  assert.equal(await fs.readFile(path.join(legacy, "same.json"), "utf8"), "old");
  assert.equal(await fs.readFile(path.join(current, "same.json"), "utf8"), "new");
  assert.deepEqual(await f.readConfig(), baseConfig());
  await fs.rename(path.join(legacy, "same.json"), path.join(legacy, "different.json"));
  assert.equal((await f.plugin.activate(f.api, f.init)).status, "active");
  assert.deepEqual((await fs.readdir(current)).sort(), ["different.json", "same.json"]);
  assert.equal(await missing(path.dirname(legacy)), true);
});

test("MA removes a disabled old package before extracting an upgrade: retain settings and Stop history", async t => {
  const f = await marketFixture(t, artifact);
  const sessions = path.join(path.dirname(f.statePath), "stop-sessions");
  await fs.mkdir(sessions, { recursive: true });
  await fs.writeFile(path.join(sessions, "history"), "previous review");
  await f.plugin.activate(f.api, f.init); await f.writeMarker(true);
  const config = await f.readConfig();
  config.plugins.entries["runtime-corrector"].config.reviewerModel = "keep/on-upgrade";
  await fs.writeFile(f.configPath, JSON.stringify(config));
  await f.disable();
  // Actual MA upgrade deletes the disabled marker intact, before downloading.
  await fs.rm(f.pluginDir, { recursive: true });
  await new Promise(resolve => setTimeout(resolve, 650));
  const newDir = path.join(path.dirname(f.pluginDir), "runtime-corrector-9.9.9");
  await fs.cp(artifact, newDir, { recursive: true });
  const next = require(path.join(newDir, "index.js"));
  assert.equal((await next.activate(f.api, { ...f.init, pluginDir: newDir })).status, "active");
  assert.equal((await f.readConfig()).plugins.entries["runtime-corrector"].config.reviewerModel, "keep/on-upgrade");
  assert.equal(await fs.readFile(path.join(sessions, "history"), "utf8"), "previous review");
});

test("a fresh install completes a confirmed removal missed while the disabled plugin was offline", async t => {
  const f = await marketFixture(t, artifact);
  await f.plugin.activate(f.api, f.init); await f.writeMarker(true); await f.disable();
  const data = path.dirname(f.statePath), sessions = path.join(data, "stop-sessions");
  await fs.mkdir(sessions);
  await fs.writeFile(path.join(sessions, "old-review"), "prior install");
  // Terminate the original observer, as when the MA process exits.
  f.stopObservers();
  await stripMarker(f);
  await fs.rm(f.pluginDir, { recursive: true });
  await fs.cp(artifact, f.pluginDir, { recursive: true }); await f.writeMarker(false);
  assert.equal((await f.plugin.activate(f.api, f.init)).status, "active");
  assert.equal(await missing(sessions), true);
});

test("escaping extension entries are rejected before any host config is changed", async t => {
  const f = await marketFixture(t, artifact), file = path.join(f.payload, "openclaw.plugin.json");
  const manifest = JSON.parse(await fs.readFile(file)); manifest.main = "../outside.mjs";
  await fs.writeFile(file, JSON.stringify(manifest));
  const pkgFile = path.join(f.payload, "package.json"), pkg = JSON.parse(await fs.readFile(pkgFile));
  pkg.openclaw.extensions = [manifest.main]; await fs.writeFile(pkgFile, JSON.stringify(pkg));
  await fs.writeFile(path.resolve(f.payload, manifest.main), "export default {};\n");
  const before = await fs.readFile(f.configPath, "utf8");
  assert.match((await f.plugin.activate(f.api, f.init)).error, /escapes/u);
  assert.equal(await fs.readFile(f.configPath, "utf8"), before);
});
