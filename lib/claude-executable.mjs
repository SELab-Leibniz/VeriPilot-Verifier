import { promises as fs } from "node:fs";
import path from "node:path";

function npmClaudeDirectory(env) {
  return env.APPDATA && path.join(env.APPDATA, "npm", "node_modules", "@anthropic-ai", "claude-code");
}

async function firstExecutable(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // Try the next known native executable location.
    }
  }
  return null;
}


export async function resolveClaudeExecutable(env = process.env, platform = process.platform) {
  const explicit = env.RUNTIME_CORRECTOR_CLAUDE_EXECUTABLE
    || env.CLAUDE_CODE_EXECUTABLE;
  if (explicit) return explicit;
  if (platform === "win32") {
    const npmDirectory = npmClaudeDirectory(env);
    const candidates = [
      npmDirectory && path.join(npmDirectory, "bin", "claude.exe"),
      env.LOCALAPPDATA
        ? path.join(env.LOCALAPPDATA, "Programs", "claude", "claude.exe")
        : null,
    ];
    return await firstExecutable(candidates) ?? "claude.exe";
  }
  return "claude";
}

export async function resolveClaudeLaunchPlan(env = process.env, platform = process.platform) {
  const executable = await resolveClaudeExecutable(env, platform);
  const explicit = env.RUNTIME_CORRECTOR_CLAUDE_EXECUTABLE || env.CLAUDE_CODE_EXECUTABLE;
  if (platform === "win32" && !explicit && executable === "claude.exe") {
    const directory = npmClaudeDirectory(env);
    const entry = await firstExecutable([directory && path.join(directory, "cli.js")]);
    // Use the npm launcher's entry directly so the invocation needs no command shell.
    if (entry) return { executable: process.execPath, argsPrefix: [entry] };
  }
  return { executable, argsPrefix: [] };
}
