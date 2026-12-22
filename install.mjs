#!/usr/bin/env node
// Adds (or with --uninstall removes) the commerce board hooks for every agent found on this machine:
// Claude Code (~/.claude/settings.json), Codex (~/.codex/hooks.json), Antigravity (~/.gemini/config/hooks.json).
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const launcher = join(here, "bin", "commerce-board");
const flags = new Set(process.argv.slice(2).filter((arg) => arg.startsWith("--")));
const uninstall = flags.has("--uninstall");
const dryRun = flags.has("--dry-run");
const home = homedir();
const MARK = "commerce-board";

const onPath = (bin) => spawnSync("sh", ["-c", `command -v ${bin}`], { stdio: "ignore" }).status === 0;
const hook = (verb, agent, timeout) => ({
  type: "command",
  command: `"${launcher}" hook ${verb} ${agent}`,
  timeout,
});
const ours = (entry) => JSON.stringify(entry).includes(MARK);

const readJson = (file) => {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, "utf8").trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${file} isn't plain JSON; add the hooks by hand (see README.md)`);
  }
};

const writeJson = (file, value) => {
  if (dryRun) {
    console.log(`  would write ${file}`);
    return;
  }
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file)) copyFileSync(file, `${file}.bak`);
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};

// Claude Code and Codex share the shape { hooks: { Event: [{ matcher?, hooks: [handler] }] } }.
const mergeGrouped = (config, events) => {
  const hooks = { ...(config.hooks ?? {}) };
  for (const event of Object.keys(hooks)) {
    hooks[event] = hooks[event].filter((group) => !ours(group));
    if (hooks[event].length === 0) delete hooks[event];
  }
  if (!uninstall) {
    for (const [event, handler] of Object.entries(events)) {
      hooks[event] = [...(hooks[event] ?? []), { hooks: [handler] }];
    }
  }
  const next = { ...config, hooks };
  if (Object.keys(hooks).length === 0) delete next.hooks;
  return next;
};


// Codex skips user hooks until they're trusted. Trust them the way its /hooks screen does:
// ask `codex app-server` for each hook's key and current hash, then record that hash in config.toml.
const trustCodexHooks = () =>
  new Promise((done) => {
    const fallback = "Codex: couldn't trust the hooks automatically; run /hooks in Codex once and trust the commerce-board hooks.";
    if (!onPath("codex")) return done(fallback);
    const server = spawn("codex", ["app-server"], { stdio: ["pipe", "pipe", "ignore"] });
    const timer = setTimeout(() => finish(fallback), 30_000);
    const waiting = new Map();
    let buffer = "";
    let next = 0;
    const finish = (message) => {
      clearTimeout(timer);
      server.kill();
      done(message);
    };
    server.on("error", () => finish(fallback));
    server.stdout.on("data", (chunk) => {
      buffer += chunk;
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          const message = JSON.parse(line);
          waiting.get(message.id)?.(message);
          waiting.delete(message.id);
        } catch {}
      }
    });
    const call = (method, params) =>
      new Promise((answer) => {
        const id = ++next;
        waiting.set(id, answer);
        server.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      });
    (async () => {
      await call("initialize", { clientInfo: { name: MARK, version: "1" } });
      server.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
      const listed = await call("hooks/list", { cwds: [home] });
      const pending = (listed.result?.data ?? [])
        .flatMap((entry) => entry.hooks)
        .filter((hook) => String(hook.command ?? "").includes(MARK))
        .filter((hook) => hook.trustStatus === "untrusted" || hook.trustStatus === "modified");
      if (pending.length === 0) return finish("Codex: hooks already trusted.");
      const value = Object.fromEntries(
        pending.map((hook) => [hook.key, { trusted_hash: hook.currentHash }]),
      );
      const wrote = await call("config/batchWrite", {
        edits: [{ keyPath: "hooks.state", value, mergeStrategy: "upsert" }],
        reloadUserConfig: true,
      });
      finish(wrote.error ? fallback : `Codex: trusted ${pending.length} hooks.`);
    })().catch(() => finish(fallback));
  });

const agents = [
  {
    name: "Claude Code",
    found: () => existsSync(join(home, ".claude")) || onPath("claude"),
    file: join(home, ".claude", "settings.json"),
    apply: (config) =>
      mergeGrouped(config, {
        SessionStart: hook("start", "claude", 20),
        SubagentStart: hook("start", "claude", 20),
        UserPromptSubmit: hook("prompt", "claude", 15),
        PostToolUse: hook("post", "claude", 15),
        SubagentStop: hook("end", "claude", 15),
        SessionEnd: hook("end", "claude", 15),
      }),
  },
  {
    name: "Codex",
    found: () => existsSync(join(process.env.CODEX_HOME ?? join(home, ".codex"))) || onPath("codex"),
    file: join(process.env.CODEX_HOME ?? join(home, ".codex"), "hooks.json"),
    apply: (config) =>
      mergeGrouped(config, {
        SessionStart: hook("start", "codex", 20),
        SubagentStart: hook("start", "codex", 20),
        UserPromptSubmit: hook("prompt", "codex", 15),
        PostToolUse: hook("post", "codex", 15),
        SubagentStop: hook("end", "codex", 15),
        SessionEnd: hook("end", "codex", 15),
      }),
    after: () => trustCodexHooks(),
  },
  {
    name: "Antigravity",
    found: () =>
      existsSync(join(home, ".gemini")) || onPath("agy") || onPath("antigravity"),
    file: join(home, ".gemini", "config", "hooks.json"),
    // Antigravity's file is { group: { Event: [...] } }; tool events nest handlers under a matcher.
    apply: (config) => {
      const next = { ...config };
      delete next[MARK];
      if (uninstall) return next;
      const post = hook("post", "antigravity", 15);
      next[MARK] = {
        SessionStart: [hook("start", "antigravity", 20)],
        PreInvocation: [hook("prompt", "antigravity", 15)],
        PostToolUse: [
          { matcher: "write_file", hooks: [post] },
          { matcher: "edit_file", hooks: [post] },
        ],
      };
      return next;
    },
  },
];

if (!uninstall && !dryRun) writeFileSync(join(here, ".node-path"), process.execPath);

let touched = 0;
const notes = [];
for (const agent of agents) {
  if (!agent.found()) {
    console.log(`- ${agent.name}: not on this machine, skipped`);
    continue;
  }
  try {
    writeJson(agent.file, agent.apply(readJson(agent.file)));
    touched++;
    console.log(`- ${agent.name}: hooks ${uninstall ? "removed from" : "added to"} ${agent.file}`);
    if (!uninstall && !dryRun && agent.after) notes.push(await agent.after());
  } catch (error) {
    console.log(`- ${agent.name}: ${error.message}`);
  }
}

if (touched === 0) console.log("No agents changed.");
else if (!uninstall) {
  console.log(`\nNew agent sessions join the commerce board. Check who's on: "${launcher}" who`);
  for (const note of notes) console.log(note);
}
