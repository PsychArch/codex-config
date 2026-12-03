import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import { describe, expect, test } from "vitest";
import { applyConfig, doctor } from "../src/commands.js";
import { planCodexMigrations } from "../src/codex-migrations.js";
import { CODEX_TARGET, inspectCodexConfig } from "../src/codex-policy.js";

const config = (settings: string) => `model = "gpt-6.2-sol"\n${settings}`;
const inspect = (settings: string) => inspectCodexConfig(config(settings), "target", { requireModel: true });
const hook = (event: string, handler: string) => `[[hooks.${event}]]\n[[hooks.${event}.hooks]]\n${handler}\n`;
const command = 'type = "command"\ncommand = "true"';
const mcpTool = 'type = "mcp_tool"\nserver = "checks"\ntool = "review"';

describe("Codex 0.173.0 compatibility", () => {
  test("pins the stable source and recognizes both GPT-6.2 models", async () => {
    expect(CODEX_TARGET.sourceRevision).toBe("fcff6f6317b59220fa4a928b10c8f75cc706960d");
    expect(CODEX_TARGET.defaultModel).toBe("gpt-6.2-sol");
    expect(CODEX_TARGET.minimumClientVersion).toBe("0.166.0");
    expect(CODEX_TARGET.models).toHaveLength(10);
    expect(CODEX_TARGET.models.slice(0, 2)).toMatchObject([
      { id: "gpt-6.2-sol", contextWindow: 500000, maxContextWindow: 872000, minimumClientVersion: "0.166.0" },
      { id: "gpt-6.2-astra", contextWindow: 272000, maxContextWindow: 872000, minimumClientVersion: "0.166.0" },
    ]);
    expect((await inspectCodexConfig('model = "gpt-6.2-astra"\n', "target", { requireModel: true })).clean).toBe(true);
  });

  test("migrates both retired search settings and preserves explicit search behavior", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codex-173-search-"));
    const target = join(dir, "config.toml");
    const input = config(`web_search = "disabled"
[tools]
client_search_provider = "standalone"
[tools.update_plan]
enabled = false
[features]
hosted_search_policy = true
mcp_connection_sharing = false
`);
    try {
      await writeFile(target, input);
      expect((await doctor({ target })).target.compatible).toBe(false);
      expect((await applyConfig({ target })).operations).toEqual(expect.arrayContaining([
        { action: "remove", path: "tools.client_search_provider" },
        { action: "remove", path: "features.hosted_search_policy" },
      ]));
      const output = await readFile(target, "utf8");
      expect(parse(output)).toMatchObject({
        web_search: "disabled",
        tools: { update_plan: { enabled: false } },
        features: { mcp_connection_sharing: false },
      });
      expect(output).not.toMatch(/client_search_provider|hosted_search_policy/);
      expect((await doctor({ target })).ok).toBe(true);
      expect((await applyConfig({ target })).changed).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("removes legacy inline search settings without deriving a search mode", () => {
    const input = config(`[profiles.old.tools]
client_search_provider = "search_mcp"
[profiles.old.features]
hosted_search_policy = false
`);
    const { outputText } = planCodexMigrations(input);
    expect(outputText).not.toMatch(/client_search_provider|hosted_search_policy|web_search/);
    expect(planCodexMigrations(outputText).changed).toBe(false);
  });

  test.each([
    hook("PreToolUse", command + '\nonFailure = "block"'),
    hook("PreToolUse", mcpTool + '\nonFailure = "block"'),
    hook("PreToolUse", command + '\nasync = true\nonFailure = "continue"'),
  ])("accepts a supported hook failure policy", async (settings) => {
    expect((await inspect(settings)).clean).toBe(true);
  });

  test.each([
    ["PreToolUse", command + "\nasync = true"],
    ["SessionEnd", command],
    ["PreModelRequest", mcpTool],
    ["PostModelRequest", command],
  ])("rejects an unsupported blocking policy on %s", async (event, handler) => {
    const result = await inspect(hook(event, handler + '\nonFailure = "block"'));
    expect(result.valid).toBe(false);
    expect(result.issues).toContainEqual(expect.objectContaining({
      severity: "error",
      code: "hook_blocking_failure_unsupported",
      path: `hooks.${event}.0.hooks.0.onFailure`,
    }));
  });

  test("leaves the file intact when apply rejects a blocking hook", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codex-173-hook-"));
    const target = join(dir, "config.toml");
    const input = config(hook("PreToolUse", command + '\nasync = true\nonFailure = "block"'));
    try {
      await writeFile(target, input);
      await expect(applyConfig({ target })).rejects.toThrow("hooks.PreToolUse.0.hooks.0.onFailure");
      expect(await readFile(target, "utf8")).toBe(input);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reports daemon updates as local managed policy", async () => {
    const result = await inspect("[features]\ndaemon_updates = false\n");
    expect(result.valid).toBe(true);
    expect(result.issues).toEqual([expect.objectContaining({
      severity: "warning",
      code: "managed_daemon_updates",
      path: "features.daemon_updates",
    })]);
  });
});
