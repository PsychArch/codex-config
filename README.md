# codex-config

## Codex shipped again. Your `config.toml` didn't get the memo.

Settings get renamed, feature flags disappear, and yesterday's perfectly good configuration quietly becomes today's archaeological site.

`codex-config` migrates your configuration to the Codex release it targets and fills in a curated daily-driver setup—without bulldozing your MCP servers, providers, projects, notices, or other custom settings.

Use it when:

- **Codex shipped again.** Bring old settings forward, remove retired options, and validate the result against the matching Codex schema and runtime rules.
- **You want a strong setup without spending Sunday reading config docs.** Add a curated profile with high reasoning, live search, fast service, memories, useful terminal status, and analytics disabled.
- **You already customized everything just so.** Existing choices stay in place by default. Your MCP servers survive the procedure.

## Try it safely

Use Node.js 22.12 or later with npm or pnpm, or run it with Bun. Choose whichever package runner already lives in your terminal:

```bash
# npm
npx --yes codex-config@latest apply --dry-run

# pnpm 11 (`pn` is the short form of `pnpm`)
pn --silent dlx codex-config@latest apply --dry-run

# Bun
bunx codex-config@latest apply --dry-run
```

The dry run shows which settings would be added, updated, or removed without changing a file. Happy with the plan? Run the same command without `--dry-run`:

```bash
npx --yes codex-config@latest apply
pn --silent dlx codex-config@latest apply
bunx codex-config@latest apply
```

This updates `$CODEX_HOME/config.toml`, or `~/.codex/config.toml` when `CODEX_HOME` is not set. Run it again after a Codex upgrade. Repeated runs produce the same result.

This release targets Codex **0.173.0**. **GPT-6.2 Sol** is the bundled default, and the catalog includes GPT-6.2 Astra and the eight previously supported models. Both GPT-6.2 entries declare a minimum client version of 0.166.0 in the upstream catalog. Normal apply preserves existing model selections and context settings. Use `--force` to adopt the bundled GPT-6.2 Sol profile.

Package versions follow the Codex CLI version used for compatibility testing, so it is easy to see which Codex release a package targets.

## The curated profile

The bundled profile is an opinionated setup for trusted local development:

| Setting | What you get |
| --- | --- |
| `gpt-6.2-sol` | The default model for the targeted Codex release |
| Expanded GPT-6.2 Sol context | Requests a 1,000,000-token window and a 900,000-token compaction threshold |
| High reasoning effort | More reasoning for coding and planning tasks |
| Live web search | Current information when a task needs it |
| Fast service tier | Priority processing when available |
| Memories enabled | Continuity across Codex sessions |
| Default-mode questions | Structured user-input prompts without switching to Plan mode |
| Analytics disabled | Less telemetry |
| Status line and terminal title | Useful model, project, context, limit, and task state at a glance |

Codex clamps the requested context window to the model's live catalog limit and caps the compaction threshold against that window. The bundled GPT-6.2 Sol record caps the raw window at 872,000 tokens before operating headroom. During a normal apply, the expanded defaults follow `gpt-6.2-sol` across built-in and OpenAI-compatible provider routes. Alternate model IDs keep their own context behavior.

The template leaves subagent selection to Codex. GPT-6.2 Sol declares V2 in its model catalog.

> [!WARNING]
> The bundled profile also sets `approval_policy = "never"` and `default_permissions = ":danger-full-access"`. It is designed for a trusted local machine, not an untrusted repository or shared environment. Review [`config.toml.template`](config.toml.template) before applying it if that permission level is not appropriate for you.

By default, recommendations are added only where you have not already made a choice. Use `--force` when you deliberately want every setting managed by `codex-config` reset to the bundled profile:

```bash
pn --silent dlx codex-config@latest apply --force
```

You can also supply your own recommendations with `--template /path/to/template.toml`.

## Your config stays yours

Compatibility migrations are intentionally more selective than replacing the whole file. `codex-config`:

- migrates legacy sandbox permissions, approval policies, feature aliases, config-key aliases, web-search flags, memory settings, and terminal display identifiers;
- moves `orchestrator.skills.enabled` to `cloud.skills.enabled` and `features.transcript_v2` to `tui.fullscreen_transcript`, preserving canonical settings;
- removes settings and feature flags that the targeted Codex release no longer uses;
- migrates the former bundled GPT-5.5 default to GPT-6.2 Sol, while preserving unfamiliar model IDs and reporting their capabilities as unverified;
- preserves supported model choices, custom provider models, customized workspace sandboxes, MCP servers, projects, providers, notices, and unrelated settings;
- validates the final result before writing it.

Comments and formatting are preserved when a change can be patched safely in place. If unusual TOML syntax makes a surgical edit ambiguous, the tool performs a canonical TOML rewrite and reports a `reformat` operation. No silent configuration archaeology.

## Check and automate

The examples below use `pn`. `npx --yes codex-config@latest` and `bunx codex-config@latest` accept the same commands and options.

```bash
# Show pending changes without writing
pn --silent dlx codex-config@latest diff

# Exit with status 1 when an update is needed
pn --silent dlx codex-config@latest check

# Validate the current config and report compatibility issues
pn --silent dlx codex-config@latest doctor
```

All commands support `--json` for machine-readable output.

Doctor also checks GCP overrides, OpenAI catalog URLs, gateway OAuth and credential-export delivery, device authorization URLs, Guardian elastic budgets and instruction caps, rollout budgets, transparent TCP and SOCKS5 combinations, AWS credential-export conflicts, confidential MCP enterprise OAuth, TUI presets, Windows sandbox conflicts, and versioned network MITM rules. An unfamiliar model produces a warning and a nonzero doctor exit status. Normal apply preserves it, and `--force` selects the bundled GPT-6.2 Sol model.

`analytics.enabled = false` disables OpenAI analytics. Custom OTLP metrics exporters remain active unless `otel.metrics_exporter = "none"` is set; existing exporter choices are preserved.

The template retains `tui.alternate_screen = "never"` for native scrollback. To use Codex's fullscreen transcript, choose `tui.alternate_screen = "auto"` (or `"always"`) and `tui.fullscreen_transcript = true`. Codex now defaults fresh memory-enabled profiles to memory v2 unless dual-write is explicitly disabled; existing v1 profiles stay on v1. The template leaves version selection to Codex and does not enable post-turn compaction. `features.instant_interrupt` now defaults on upstream; the template leaves it and `auto_review.circuit_break_action` at their upstream defaults. Removed `tui.prompt_suggestions` settings and the obsolete `features.apply_patch_preserve_line_endings` flag are cleaned up, including in legacy inline profile tables. The removed `features.code_mode_tool_description_first` flag is also cleaned up. Codex always preserves patch line endings now.

Codex 0.162.1 also supports custom provider capability overrides, Guardian transcript/classifier settings, microphone channel selection, transcript mouse scroll speed, and Agent Command Center grouping and shortcuts. Explicit settings are preserved and validated; these options are not added to the curated template. Codex 0.164.0 adds TUI presets, plugin defaults and remote metadata, model-request hooks, and opt-in background compaction. Codex 0.167.1 adds GPT-6.1 Terra, GCP provider support, OpenAI catalog routing, default gateway OAuth Authorization delivery, and MITM signing/body substitution.

Codex 0.169.0 adds gateway credential-export commands and device-code authorization, opt-in terminal workspaces, fullscreen turn collapsing, and OSC 777 notifications. `tui.sidebar_width_percent` accepts 1–99. These settings are supported without changing the curated template. The removed `features.plugin_discovery_prefetch` flag is cleaned up. Deprecated `features.multi_agent` values remain preserved because they still control the V1 fallback; use `agents.enabled` for agent opt-ins, accounting for explicit `multi_agent_v2` enablement. Removed Guardian prompt overrides are reported and preserved for manual review; additional enforced policy belongs in managed `requirements.toml`. See the [stable drift analysis](docs/codex-0.169.0-analysis.md) for runtime constraints and defaults.

Retired `plugins.<plugin>.mcp_servers.<server>.ema_auth` overlays receive a doctor warning and remain preserved: Codex disables the affected plugin server while the overlay is present. Configure enterprise authentication through a trusted non-project MCP registration before manually removing the old overlay. Apply does not remove authentication policy automatically.

Codex 0.172.0 supports opt-in asynchronous Guardian elastic budgets, selected Code Mode exec-result reservations, MCP status-line providers, marketplace auto-update, and refreshable OTLP HTTP headers carried forward from the alpha. It also supports response processing, rollout trace limits, Code Mode heartbeats, and per-tool connected-app approval reviewers. Optional stdio MCP servers with cached tool lists start lazily by default. The obsolete `features.code_mode_host_grpc` flag is removed during apply. See the [0.172.0 drift analysis](docs/codex-0.172.0-analysis.md).

Codex 0.173.0 enables MCP connection sharing by default. Apply removes the retired `tools.client_search_provider` and `features.hosted_search_policy` settings and preserves explicit `web_search` modes. Validation rejects blocking policies on asynchronous hooks and events that cannot block. Doctor warns when `features.daemon_updates` is set in user config because that control belongs to local managed policy. [0.173.0 drift analysis](docs/codex-0.173.0-analysis.md)

## Profiles and custom paths

Codex profiles use separate files under `$CODEX_HOME`:

```bash
pn --silent dlx codex-config@latest apply --profile work
codex --profile work
```

Use `--target /path/to/config.toml` to manage another file. Use `--template /path/to/template.toml` to supply your own recommendations.

Legacy `profile = "..."` selectors and `[profiles.<name>]` tables are reported but are not split automatically: that migration creates multiple sibling files and may conflict with existing profile files. Move each legacy table to `$CODEX_HOME/<name>.config.toml`, then manage it with `--profile <name>`.

## Development

```bash
pnpm install
pnpm test
pnpm run check
pnpm run build
```

Maintainers can refresh the bundled schema and Codex compatibility metadata from a Codex source checkout with:

```bash
pnpm sync:codex -- --source /path/to/codex
```

The source checkout must include complete first-parent history so retired configuration keys can be detected. The sync script discovers visible, API-supported GPT-6 (including minor releases) and GPT-5.6 models, orders them by upstream priority, and derives the default from the upstream picker order. It fails if that default falls outside the curated families.

Version-bump merges to `main` run the checks and build, create the matching stable GitHub release, and publish to npm through the existing trusted publishing workflow. Package edits that keep the same version do not release. Existing npm versions are skipped on retries.
