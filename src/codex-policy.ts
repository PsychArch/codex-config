import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { Ajv, type ErrorObject, type ValidateFunction } from "ajv/dist/ajv.js";
import { parse } from "smol-toml";
import { LEGACY_DEFAULT_MODELS, RETIRED_TUI_KEYS, STATUS_LINE_LEGACY_IDS, TERMINAL_TITLE_LEGACY_IDS } from "./codex-migrations.js";
import { gatewayOAuthIssues } from "./gateway-oauth-policy.js";
import { validCredentialExportCommand } from "./credential-export-policy.js";
import { guardianPolicyIssues } from "./guardian-policy.js";
import { CODEX_TARGET } from "./codex-target.generated.js";
import { defaultSchemaPath } from "./paths.js";

export interface ConfigIssue {
  severity: "error" | "warning";
  code: string;
  path: string;
  message: string;
}

export interface ConfigInspection {
  valid: boolean;
  clean: boolean;
  issues: ConfigIssue[];
}

let validatorPromise: Promise<ValidateFunction> | undefined;

export async function inspectCodexConfig(
  text: string,
  label: string,
  options: { requireModel: boolean },
): Promise<ConfigInspection> {
  let parsed: unknown;
  try {
    parsed = parse(text, { integersAsBigInt: "asNeeded" });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return inspectionFromIssues([
      {
        severity: "error",
        code: "invalid_toml",
        path: "",
        message: `Invalid ${label} TOML: ${message}`,
      },
    ]);
  }

  const issues: ConfigIssue[] = [];
  const validator = await configValidator();
  if (!validator(schemaValue(parsed))) {
    issues.push(
      ...(validator.errors ?? []).flatMap((error) => {
        const disposition = runtimeCompatibilityDisposition(parsed, error);
        return disposition === "ignore" ? [] : [schemaIssue(error, disposition)];
      }),
    );
  }
  issues.push(...runtimeSemanticIssues(parsed));
  issues.push(...policyIssues(parsed, options));
  return inspectionFromIssues(deduplicateIssues(issues));
}

export function formatConfigIssues(label: string, inspection: ConfigInspection): string {
  return inspection.issues
    .map((issue) => {
      const location = issue.path ? ` at ${issue.path}` : "";
      return `${label}${location}: ${issue.message}`;
    })
    .join("\n");
}

export { CODEX_TARGET };

async function configValidator(): Promise<ValidateFunction> {
  validatorPromise ??= readFile(defaultSchemaPath(), "utf8").then((text) => {
    const schema = JSON.parse(text) as {
      definitions: Record<string, Record<string, unknown>>;
    };
    // Schemars omits the flattened map's value schema. Restore the Rust
    // PermissionsToml -> PermissionProfileToml relationship for validation only;
    // keep the bundled upstream schema byte-for-byte unchanged.
    schema.definitions.PermissionsToml = {
      ...schema.definitions.PermissionsToml,
      additionalProperties: { $ref: "#/definitions/PermissionProfileToml" },
    };
    const ajv = new Ajv({ allErrors: true, strict: false });
    addNumericFormats(ajv);
    return ajv.compile(schema);
  });
  return validatorPromise;
}

function policyIssues(parsed: unknown, options: { requireModel: boolean }): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const modelValue = getPath(parsed, ["model"]);
  const modelProvider = getPath(parsed, ["model_provider"]);
  const usesOpenAIModelCatalog =
    (modelProvider === undefined || modelProvider === "openai") &&
    getPath(parsed, ["openai_base_url"]) === undefined &&
    getPath(parsed, ["oss_provider"]) === undefined &&
    getPath(parsed, ["model_catalog_json"]) === undefined;
  const model =
    usesOpenAIModelCatalog && typeof modelValue === "string"
      ? CODEX_TARGET.models.find((candidate) => candidate.id === modelValue)
      : undefined;

  if (modelValue === undefined && options.requireModel) {
    issues.push({
      severity: "error",
      code: "model_required",
      path: "model",
      message: `A supported Codex model is required; use ${CODEX_TARGET.defaultModel}.`,
    });
  } else if (
    usesOpenAIModelCatalog &&
    typeof modelValue === "string" &&
    !model
  ) {
    issues.push({
      severity: LEGACY_DEFAULT_MODELS.includes(modelValue) ? "error" : "warning",
      code: LEGACY_DEFAULT_MODELS.includes(modelValue) ? "unsupported_model" : "unverified_model",
      path: "model",
      message: LEGACY_DEFAULT_MODELS.includes(modelValue)
        ? `This legacy bundled model migrates to ${CODEX_TARGET.defaultModel}.`
        : "This model is not in the bundled catalog. It will be preserved, but its capabilities cannot be verified.",
    });
  }

  if (model) {
    for (const path of [["model_reasoning_effort"], ["plan_mode_reasoning_effort"]]) {
      const effort = getPath(parsed, path);
      if (typeof effort === "string" && !model.reasoningEfforts.includes(effort as never)) {
        issues.push({
          severity: "error",
          code: "unsupported_reasoning_effort",
          path: path.join("."),
          message: `${model.id} supports reasoning efforts: ${model.reasoningEfforts.join(", ")}.`,
        });
      }
    }

    const serviceTier = getPath(parsed, ["service_tier"]);
    if (typeof serviceTier === "string") {
      const canonicalTier = serviceTier === "fast" ? "priority" : serviceTier;
      if (canonicalTier !== "default" && !model.serviceTiers.includes(canonicalTier as never)) {
        issues.push({
          severity: "error",
          code: "unsupported_service_tier",
          path: "service_tier",
          message: `${model.id} supports service tiers: default, ${model.serviceTiers.join(", ")} (fast is an alias for priority).`,
        });
      }
    }
  }

  if (
    usesOpenAIModelCatalog &&
    (model !== undefined || (typeof modelValue === "string" && LEGACY_DEFAULT_MODELS.includes(modelValue))) &&
    hasPath(parsed, ["personality"]) &&
    getPath(parsed, ["personality"]) !== "none" &&
    !model?.supportsPersonality
  ) {
    issues.push({
      severity: "warning",
      code: "unsupported_personality",
      path: "personality",
      message: "This model does not provide selectable friendly or pragmatic personality instructions.",
    });
  }

  if (hasPath(parsed, ["experimental_use_unified_exec_tool"])) {
    issues.push({
      severity: "warning",
      code: "legacy_feature_alias",
      path: "experimental_use_unified_exec_tool",
      message: "Use features.unified_exec instead of this legacy top-level toggle.",
    });
  }

  if (hasPath(parsed, ["profile"])) {
    issues.push({
      severity: "error",
      code: "legacy_profile_selector",
      path: "profile",
      message:
        "Inline profile selection is no longer supported; use `codex --profile <name>` with `$CODEX_HOME/<name>.config.toml`.",
    });
  }

  const legacyProfiles = getPath(parsed, ["profiles"]);
  if (isRecord(legacyProfiles) && Object.keys(legacyProfiles).length > 0) {
    issues.push({
      severity: "warning",
      code: "legacy_profiles",
      path: "profiles",
      message:
        "Inline profile tables are no longer consumed; move each profile to `$CODEX_HOME/<name>.config.toml`.",
    });
  }

  for (const [alias, canonical] of Object.entries(CODEX_TARGET.legacyFeatureAliases)) {
    if (!hasPath(parsed, ["features", alias])) {
      continue;
    }
    const message = CODEX_TARGET.removedFeatureKeys.includes(canonical as never)
      ? "This legacy alias maps to a removed feature and should be deleted."
      : alias === "web_search"
        ? "Use the top-level web_search mode instead of this legacy feature alias."
        : `Use features.${canonical} instead of this legacy feature alias.`;
    issues.push({
      severity: "warning",
      code: "legacy_feature_alias",
      path: `features.${alias}`,
      message,
    });
  }

  for (const key of CODEX_TARGET.removedFeatureKeys) {
    if (hasPath(parsed, ["features", ...key.split(".")]) || hasPath(parsed, ["features", key])) {
      issues.push({
        severity: "warning",
        code: "removed_feature",
        path: `features.${key}`,
        message: "This feature flag is a removed compatibility no-op.",
      });
    }
  }
  for (const key of CODEX_TARGET.retiredFeatureKeys) {
    if (hasPath(parsed, ["features", key])) {
      issues.push({
        severity: "warning",
        code: "retired_feature",
        path: `features.${key}`,
        message: "This historical feature flag is no longer recognized by the targeted Codex source.",
      });
    }
  }
  for (const key of CODEX_TARGET.deprecatedFeatureKeys) {
    if (hasPath(parsed, ["features", key])) {
      issues.push({
        severity: "warning",
        code: "deprecated_feature",
        path: `features.${key}`,
        message: key === "multi_agent"
          ? "This deprecated flag still controls the V1 fallback. Use agents.enabled for agent opt-ins; explicit multi_agent_v2 enablement takes precedence. The existing value is preserved."
          : "This feature flag is deprecated in the targeted Codex source.",
      });
    }
  }

  appendLegacyIdIssues(issues, parsed, ["tui", "status_line"], STATUS_LINE_LEGACY_IDS);
  appendLegacyIdIssues(
    issues,
    parsed,
    ["tui", "terminal_title"],
    TERMINAL_TITLE_LEGACY_IDS,
  );
  appendRuntimeCompatibilityIssues(issues, parsed);
  return issues;
}

function appendRuntimeCompatibilityIssues(issues: ConfigIssue[], parsed: unknown): void {
  const aliases: Array<{ legacyPath: readonly string[]; canonicalPath: readonly string[] }> = [
    ...CODEX_TARGET.configKeyAliases,
    { legacyPath: ["orchestrator", "skills", "enabled"], canonicalPath: ["cloud", "skills", "enabled"] },
  ];
  for (const { legacyPath, canonicalPath } of aliases) {
    if (hasPath(parsed, [...legacyPath])) {
      issues.push({ severity: "warning", code: "runtime_config_alias", path: legacyPath.join("."),
        message: `Use ${canonicalPath.join(".")} instead.` });
    }
  }
  if (hasPath(parsed, ["disable_paste_burst"])) {
    issues.push({
      severity: "warning",
      code: "runtime_config_alias",
      path: "disable_paste_burst",
      message: "Use tui.disable_paste_burst instead.",
    });
  }
  const scopes: string[][] = [[]];
  const profiles = getPath(parsed, ["profiles"]);
  if (isRecord(profiles)) {
    scopes.push(...Object.keys(profiles).map((name) => ["profiles", name]));
  }
  for (const scope of scopes) {
    const daemonUpdatesPath = [...scope, "features", "daemon_updates"];
    if (typeof getPath(parsed, daemonUpdatesPath) === "boolean") {
      issues.push({
        severity: "warning",
        code: "managed_daemon_updates",
        path: daemonUpdatesPath.map(formatPathSegment).join("."),
        message: "Codex only applies this setting from local managed requirements or MDM policy.",
      });
    }
    for (const key of RETIRED_TUI_KEYS) {
      const path = [...scope, "tui", key];
      if (hasPath(parsed, path)) {
        issues.push({ severity: "warning", code: "removed_config_key", path: path.join("."),
          message: "This TUI setting is no longer consumed by Codex and should be removed." });
      }
    }
    const classifierPath = [...scope, "features", "guardianv2", "async_classifier_mode"];
    if (hasPath(parsed, classifierPath)) {
      issues.push({ severity: "warning", code: "ignored_guardian_classifier_mode", path: classifierPath.join("."),
        message: "Guardian asynchronous classification always uses conversations; this deprecated setting is ignored." });
    }
    const toolsWebSearchPath = [...scope, "tools", "web_search"];
    if (typeof getPath(parsed, toolsWebSearchPath) === "boolean") {
      issues.push({
        severity: "warning",
        code: "ignored_web_search_boolean",
        path: toolsWebSearchPath.join("."),
        message: "Codex accepts but ignores this boolean; remove it or set top-level web_search.",
      });
    }
    for (const key of ["js_repl_node_path", "js_repl_node_module_dirs"] as const) {
      const path = [...scope, key];
      if (hasPath(parsed, path)) {
        issues.push({
          severity: "warning",
          code: "deprecated_js_repl_setting",
          path: path.join("."),
          message: "This deprecated JavaScript REPL setting is ignored.",
        });
      }
    }
  }
  const plugins = getPath(parsed, ["plugins"]);
  if (isRecord(plugins)) {
    for (const [pluginName, plugin] of Object.entries(plugins)) {
      const servers = getPath(plugin, ["mcp_servers"]);
      if (!isRecord(servers)) {
        continue;
      }
      for (const [serverName, server] of Object.entries(servers)) {
        if (hasPath(server, ["ema_auth"])) {
          issues.push({
            severity: "warning",
            code: "unsupported_plugin_ema_auth",
            path: ["plugins", pluginName, "mcp_servers", serverName, "ema_auth"]
              .map(formatPathSegment).join("."),
            message: "Plugin EMA overlays are retired; Codex disables this server while ema_auth is present. The overlay is preserved because removing it could change authentication behavior. Configure enterprise authentication in a trusted non-project MCP registration before removing it.",
          });
        }
      }
    }
  }
  for (const [table, legacyKey, canonicalKey] of [
    [
      "ghost_snapshot",
      "ignore_untracked_files_over_bytes",
      "ignore_large_untracked_files",
    ],
    [
      "ghost_snapshot",
      "large_untracked_dir_warning_threshold",
      "ignore_large_untracked_dirs",
    ],
  ] as const) {
    if (hasPath(parsed, [table, legacyKey])) {
      issues.push({
        severity: "warning",
        code: "runtime_config_alias",
        path: `${table}.${legacyKey}`,
        message: `Use ${table}.${canonicalKey} instead.`,
      });
    }
  }
}

function appendLegacyIdIssues(
  issues: ConfigIssue[],
  parsed: unknown,
  path: string[],
  legacyIds: readonly string[],
): void {
  const value = getPath(parsed, path);
  if (
    Array.isArray(value) &&
    value.some((item) => typeof item === "string" && legacyIds.includes(item))
  ) {
    issues.push({
      severity: "warning",
      code: "legacy_tui_id",
      path: path.join("."),
      message: "Use the current canonical TUI item identifiers.",
    });
  }
}

function schemaIssue(
  error: ErrorObject,
  severity: ConfigIssue["severity"] = "error",
): ConfigIssue {
  const path = jsonPointerToPath(error.instancePath);
  const unknownProperty =
    error.keyword === "additionalProperties" &&
    typeof error.params.additionalProperty === "string"
      ? error.params.additionalProperty
      : undefined;
  return {
    severity,
    code: `schema_${error.keyword}`,
    path: [path, unknownProperty].filter(Boolean).join("."),
    message: error.message ?? "Does not match the Codex configuration schema.",
  };
}

function runtimeCompatibilityDisposition(
  parsed: unknown,
  error: ErrorObject,
): ConfigIssue["severity"] | "ignore" {
  const unknownProperty =
    error.keyword === "additionalProperties" &&
    typeof error.params.additionalProperty === "string"
      ? error.params.additionalProperty
      : undefined;
  const instancePath = jsonPointerSegments(error.instancePath);
  if (
    instancePath.at(-1) === "features" &&
    unknownProperty === "artifact" &&
    typeof getPath(parsed, [...instancePath, "artifact"]) === "boolean"
  ) {
    return "ignore";
  }
  if (
    instancePath.at(-1) === "web_search" &&
    instancePath.at(-2) === "tools" &&
    typeof getPath(parsed, instancePath) === "boolean"
  ) {
    return "ignore";
  }
  if (
    error.keyword === "additionalProperties" &&
    unknownProperty !== undefined &&
    isRuntimeCompatibilityProperty(parsed, instancePath, unknownProperty)
  ) {
    return "ignore";
  }
  if (
    (error.instancePath === "/experimental_thread_store" ||
      error.instancePath.startsWith("/experimental_thread_store/")) &&
    isInMemoryThreadStore(getPath(parsed, ["experimental_thread_store"]))
  ) {
    return "ignore";
  }
  return "error";
}

function isRuntimeCompatibilityProperty(
  parsed: unknown,
  tablePath: string[],
  property: string,
): boolean {
  const value = getPath(parsed, [...tablePath, property]);
  // Upstream consumes any legacy EMA value and disables the plugin server.
  // Keep that fail-closed behavior instead of deleting its authentication policy.
  if (
    property === "ema_auth" && tablePath.length === 4 &&
    tablePath[0] === "plugins" && tablePath[2] === "mcp_servers"
  ) {
    return true;
  }
  if (
    RETIRED_TUI_KEYS.includes(property as never) &&
    ((tablePath.length === 1 && tablePath[0] === "tui") ||
      (tablePath.length === 3 && tablePath[0] === "profiles" && tablePath[2] === "tui"))
  ) {
    return true;
  }
  if (
    property === "no_memories_if_mcp_or_web_search" &&
    tablePath.at(-1) === "memories"
  ) {
    return typeof value === "boolean";
  }
  if (
    tablePath.at(-1) === "ghost_snapshot" &&
    (property === "ignore_untracked_files_over_bytes" ||
      property === "large_untracked_dir_warning_threshold")
  ) {
    return typeof value === "number" || typeof value === "bigint";
  }
  const isConfigOrProfile =
    tablePath.length === 0 ||
    (tablePath.length === 2 && tablePath[0] === "profiles");
  if (!isConfigOrProfile) {
    return false;
  }
  if (property === "js_repl_node_path") {
    return typeof value === "string";
  }
  if (property === "js_repl_node_module_dirs") {
    return Array.isArray(value) && value.every((item) => typeof item === "string");
  }
  return false;
}

function isInMemoryThreadStore(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.type === "in_memory" &&
    typeof value.id === "string" &&
    Object.keys(value).every((key) => key === "type" || key === "id")
  );
}

function schemaValue(value: unknown): unknown {
  if (typeof value === "bigint") {
    return Number(value);
  }
  if (value instanceof Date) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(schemaValue);
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, schemaValue(child)]),
    );
  }
  return value;
}

function addNumericFormats(ajv: Ajv): void {
  const minimumTomlInteger = Number(-9_223_372_036_854_775_808n);
  const maximumTomlInteger = Number(9_223_372_036_854_775_807n);
  const integer = (minimum: number, maximum: number) => ({
    type: "number" as const,
    validate: (value: number) =>
      Number.isInteger(value) && value >= minimum && value <= maximum,
  });
  ajv.addFormat("uint8", integer(0, 255));
  ajv.addFormat("uint16", integer(0, 65_535));
  ajv.addFormat("uint32", integer(0, 4_294_967_295));
  ajv.addFormat("uint", integer(0, maximumTomlInteger));
  ajv.addFormat("uint64", integer(0, maximumTomlInteger));
  ajv.addFormat("int32", integer(-2_147_483_648, 2_147_483_647));
  ajv.addFormat("int64", integer(minimumTomlInteger, maximumTomlInteger));
  ajv.addFormat("double", {
    type: "number",
    validate: (value: number) => Number.isFinite(value),
  });
}

function runtimeSemanticIssues(parsed: unknown): ConfigIssue[] {
  return [
    ...tomlIntegerRangeIssues(parsed),
    ...hookFailurePolicyIssues(parsed),
    ...mcpServerIssues(parsed),
    ...enterpriseIdpIssues(parsed),
    ...tuiPresetIssues(parsed),
    ...windowsSandboxIssues(parsed),
    ...transparentTcpIssues(parsed),
    ...networkMitmIssues(parsed),
    ...modelProviderIssues(parsed),
    ...guardianPolicyIssues(parsed),
    ...rolloutBudgetIssues(parsed),
    ...providerSelectionIssues(parsed),
  ];
}

function hookFailurePolicyIssues(parsed: unknown): ConfigIssue[] {
  const hooks = getPath(parsed, ["hooks"]);
  if (!isRecord(hooks)) {
    return [];
  }

  const issues: ConfigIssue[] = [];
  const nonBlockingEvents = ["SessionEnd", "PreModelRequest", "PostModelRequest"];
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) {
      continue;
    }
    for (const [groupIndex, group] of groups.entries()) {
      const handlers = getPath(group, ["hooks"]);
      if (!Array.isArray(handlers)) {
        continue;
      }
      for (const [handlerIndex, handler] of handlers.entries()) {
        if (!isRecord(handler) || handler.onFailure !== "block" ||
          (handler.type !== "command" && handler.type !== "mcp_tool")) {
          continue;
        }
        if (nonBlockingEvents.includes(event) || (handler.type === "command" && handler.async === true)) {
          const path = `hooks.${formatPathSegment(event)}.${groupIndex}.hooks.${handlerIndex}.onFailure`;
          issues.push(runtimeIssue("hook_blocking_failure_unsupported", path,
            "Codex skips this hook because onFailure = \"block\" requires a synchronous hook that supports blocking."));
        }
      }
    }
  }
  return issues;
}

function rolloutBudgetIssues(parsed: unknown): ConfigIssue[] {
  const path = "features.rollout_budget";
  const budget = getPath(parsed, ["features", "rollout_budget"]);
  const missingLimit = () => runtimeIssue("rollout_budget_limit_required", path,
    "An enabled rollout budget requires limit_tokens or limit_budget.");
  if (budget === true) {
    return [missingLimit()];
  }
  if (!isRecord(budget)) {
    return [];
  }
  if (budget.limit_tokens !== undefined && budget.limit_budget !== undefined) {
    return [runtimeIssue("rollout_budget_conflicting_limits", path,
      "Set either limit_tokens or limit_budget.")];
  }
  if (budget.enabled !== true) {
    return [];
  }
  if (budget.limit_tokens === undefined && budget.limit_budget === undefined) {
    return [missingLimit()];
  }

  const reminders = budget.reminder_at_remaining_tokens;
  const reminderPath = `${path}.reminder_at_remaining_tokens`;
  if (reminders === undefined) {
    return [runtimeIssue("rollout_budget_reminders_required", reminderPath,
      "An enabled rollout budget requires an explicit reminder threshold array.")];
  }
  if (!Array.isArray(reminders)) {
    return [];
  }

  // A whole-token limit remains exact. A fractional limit is an upstream f64,
  // rounded up before comparison with exact integer thresholds.
  let limit = tomlInteger(budget.limit_tokens);
  const fractionalLimit = budget.limit_budget;
  if (typeof fractionalLimit === "number" || typeof fractionalLimit === "bigint") {
    const allowance = Number(fractionalLimit);
    if (Number.isFinite(allowance) && allowance > 0) {
      limit = BigInt(Math.ceil(allowance));
    }
  }
  if (limit === undefined || limit <= 0n) {
    return []; // The schema reports invalid allowances.
  }
  const upperBound = limit;
  return reminders.flatMap((value, index) => {
    const threshold = tomlInteger(value);
    return threshold !== undefined && (threshold <= 0n || threshold >= upperBound)
      ? [runtimeIssue("rollout_budget_invalid_threshold", `${reminderPath}.${index}`,
        "Reminder thresholds must be positive and below the rollout allowance.")]
      : [];
  });
}

function tomlInteger(value: unknown): bigint | undefined {
  if (typeof value === "bigint") {
    return value;
  }
  return typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value) : undefined;
}

function tomlIntegerRangeIssues(parsed: unknown): ConfigIssue[] {
  const minimum = -9_223_372_036_854_775_808n;
  const maximum = 9_223_372_036_854_775_807n;
  const issues: ConfigIssue[] = [];

  const visit = (value: unknown, path: string[]): void => {
    if (typeof value === "bigint") {
      if (value < minimum || value > maximum) {
        issues.push(
          runtimeIssue(
            "toml_integer_out_of_range",
            path.map(formatPathSegment).join("."),
            "TOML integers must fit in the signed 64-bit range.",
          ),
        );
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((child, index) => visit(child, [...path, String(index)]));
      return;
    }
    if (isRecord(value)) {
      for (const [key, child] of Object.entries(value)) {
        visit(child, [...path, key]);
      }
    }
  };

  visit(parsed, []);
  return issues;
}

function mcpServerIssues(parsed: unknown): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const servers = getPath(parsed, ["mcp_servers"]);
  if (!isRecord(servers)) {
    return issues;
  }

  for (const [name, value] of Object.entries(servers)) {
    if (!isRecord(value)) {
      continue;
    }
    const basePath = `mcp_servers.${formatPathSegment(name)}`;
    if (isRecord(value.oauth) && value.oauth.authorization_server_issuer !== undefined && value.auth !== "ema_auth") {
      issues.push(runtimeIssue("mcp_invalid_oauth_issuer", `${basePath}.oauth.authorization_server_issuer`,
        'oauth.authorization_server_issuer requires auth = "ema_auth".'));
    }
    if (isRecord(value.oauth) && value.oauth.client_secret !== undefined) {
      const secretPath = `${basePath}.oauth.client_secret`;
      const blank = (field: unknown): boolean => typeof field !== "string" || field.trim() === "";
      if (typeof value.oauth.client_secret === "string" && value.oauth.client_secret.trim() === "") {
        issues.push(runtimeIssue("mcp_invalid_oauth_client_secret", secretPath,
          "oauth.client_secret must not be empty."));
      }
      if (blank(value.oauth.client_id)) {
        issues.push(runtimeIssue("mcp_invalid_oauth_client_secret", secretPath,
          "oauth.client_secret requires oauth.client_id."));
      }
      if (value.auth === "ema_auth" && blank(value.oauth.authorization_server_issuer)) {
        issues.push(runtimeIssue("mcp_invalid_oauth_client_secret", secretPath,
          "Confidential ema_auth requires oauth.authorization_server_issuer."));
      }
    }
    if (isRecord(value.oauth) && value.oauth.token_endpoint_auth_method !== undefined) {
      const path = `${basePath}.oauth.token_endpoint_auth_method`;
      if (value.auth !== "ema_auth") {
        issues.push(runtimeIssue("mcp_invalid_oauth_auth_method", path,
          'oauth.token_endpoint_auth_method requires auth = "ema_auth".'));
      }
      if (value.oauth.client_secret === undefined) {
        issues.push(runtimeIssue("mcp_invalid_oauth_auth_method", path,
          "oauth.token_endpoint_auth_method requires oauth.client_secret."));
      }
    }
    if (value.auth === "ema_auth") {
      if (value.environment_id !== undefined && value.environment_id !== "local") {
        issues.push(runtimeIssue("mcp_invalid_ema_transport", `${basePath}.environment_id`,
          "ema_auth requires a host-owned MCP connection."));
      }
      for (const field of ["bearer_token_env_var", "http_headers", "env_http_headers", "http_headers_helper"]) {
        const fieldValue = value[field];
        if (fieldValue !== undefined && (!isRecord(fieldValue) || Object.keys(fieldValue).length > 0)) {
          issues.push(runtimeIssue("mcp_invalid_ema_transport", `${basePath}.${field}`,
            "ema_auth cannot be combined with alternate HTTP credentials."));
        }
      }
    }
    const hasCommand = typeof value.command === "string";
    const hasUrl = typeof value.url === "string";
    if (!hasCommand && !hasUrl) {
      issues.push(runtimeIssue("mcp_invalid_transport", basePath, "Set exactly one of command or url."));
      continue;
    }

    const unsupportedFields = hasCommand
      ? [
          "url",
          "bearer_token_env_var",
          "bearer_token",
          "http_headers",
          "env_http_headers",
          "oauth",
          "oauth_resource",
          "auth",
        ]
      : ["args", "env", "env_vars", "cwd", "bearer_token"];
    for (const field of unsupportedFields) {
      if (Object.prototype.hasOwnProperty.call(value, field)) {
        issues.push(
          runtimeIssue(
            "mcp_unsupported_transport_field",
            `${basePath}.${field}`,
            `${field} is not supported for ${hasCommand ? "stdio" : "streamable_http"} transport.`,
          ),
        );
      }
    }

    if (hasCommand && Array.isArray(value.env_vars)) {
      for (const [index, envVar] of value.env_vars.entries()) {
        if (
          isRecord(envVar) &&
          typeof envVar.source === "string" &&
          envVar.source !== "local" &&
          envVar.source !== "remote"
        ) {
          issues.push(
            runtimeIssue(
              "mcp_invalid_env_source",
              `${basePath}.env_vars.${index}.source`,
              "Expected local or remote.",
            ),
          );
        }
      }
    }

    for (const field of ["startup_timeout_sec", "tool_timeout_sec"] as const) {
      const timeout = value[field];
      if (
        (typeof timeout === "number" && (!Number.isFinite(timeout) || timeout < 0)) ||
        (typeof timeout === "bigint" && timeout < 0n)
      ) {
        issues.push(
          runtimeIssue(
            "mcp_invalid_timeout",
            `${basePath}.${field}`,
            "Expected a finite, non-negative duration.",
          ),
        );
      }
    }
  }
  return issues;
}

function enterpriseIdpIssues(parsed: unknown): ConfigIssue[] {
  const idp = getPath(parsed, ["mcp_enterprise_managed_auth", "idp"]);
  if (!isRecord(idp)) {
    return [];
  }
  const issues: ConfigIssue[] = [];
  if (typeof idp.client_secret === "string" && idp.client_secret.trim() === "") {
    issues.push(runtimeIssue("mcp_invalid_idp_client_secret", "mcp_enterprise_managed_auth.idp.client_secret",
      "Enterprise IdP client_secret must not be empty."));
  }
  if (idp.token_endpoint_auth_method !== undefined && idp.client_secret === undefined) {
    issues.push(runtimeIssue("mcp_invalid_idp_auth_method", "mcp_enterprise_managed_auth.idp.token_endpoint_auth_method",
      "Enterprise IdP token_endpoint_auth_method requires client_secret."));
  }
  return issues;
}

function tuiPresetIssues(parsed: unknown): ConfigIssue[] {
  const presets = getPath(parsed, ["tui", "presets"]);
  if (!isRecord(presets)) {
    return [];
  }
  const issues: ConfigIssue[] = [];
  for (const [slot, preset] of Object.entries(presets)) {
    const path = `tui.presets.${formatPathSegment(slot)}`;
    if (!/^[0-9]$/.test(slot)) {
      issues.push(runtimeIssue("invalid_tui_preset", path, "Preset slot must be a single digit from 0 to 9."));
    }
    if (!isRecord(preset) || typeof preset.input !== "string") {
      continue;
    }
    const input = preset.input;
    if (input.trim() === "" || input.trimStart().startsWith("!") || Buffer.byteLength(input, "utf8") > 8_000) {
      issues.push(runtimeIssue("invalid_tui_preset", `${path}.input`,
        "Preset input must be nonempty, at most 8,000 UTF-8 bytes, and a prompt or slash command rather than a shell command."));
    }
  }
  return issues;
}

function windowsSandboxIssues(parsed: unknown): ConfigIssue[] {
  return getPath(parsed, ["windows", "sandbox"]) === "mxc" &&
    getPath(parsed, ["windows", "allow_mxc"]) === false
    ? [runtimeIssue("windows_mxc_disabled", "windows.sandbox",
      'windows.sandbox = "mxc" is not allowed when windows.allow_mxc = false.')]
    : [];
}

function transparentTcpIssues(parsed: unknown): ConfigIssue[] {
  const path = "features.network_proxy";
  const proxy = getPath(parsed, ["features", "network_proxy"]);
  const settings = isRecord(proxy) ? proxy : undefined;
  if (proxy !== true && settings?.enabled !== true) {
    return [];
  }
  const conflict = (settingPath: string) => runtimeIssue(
    "network_transparent_tcp_requires_socks5", settingPath,
    "Transparent TCP requires an enabled managed SOCKS5 proxy.",
  );
  if (settings?.transparent_tcp === true && settings.enable_socks5 === false) {
    return [conflict(`${path}.transparent_tcp`)];
  }

  const name = getPath(parsed, ["default_permissions"]);
  if (typeof name !== "string") {
    return [];
  }
  const profile = getPath(parsed, ["permissions", name]);
  if (!isRecord(profile) || profile.extends !== undefined ||
    !isRecord(profile.network) || profile.network.enabled !== true) {
    return [];
  }
  const transparentTcp = settings?.transparent_tcp ?? profile.network.transparent_tcp;
  const socks5 = settings?.enable_socks5 ?? profile.network.enable_socks5;
  if (transparentTcp !== true || socks5 !== false) {
    return [];
  }
  const source = settings?.transparent_tcp === true
    ? path
    : `permissions.${formatPathSegment(name)}.network`;
  return [conflict(`${source}.transparent_tcp`)];
}

function networkMitmIssues(parsed: unknown): ConfigIssue[] {
  const permissions = getPath(parsed, ["permissions"]);
  if (!isRecord(permissions)) {
    return [];
  }
  const issues: ConfigIssue[] = [];
  for (const [profile, value] of Object.entries(permissions)) {
    const mitm = getPath(value, ["network", "mitm"]);
    if (!isRecord(mitm)) {
      continue;
    }
    const path = `permissions.${formatPathSegment(profile)}.network.mitm`;
    if (isRecord(mitm.actions)) {
      for (const [name, action] of Object.entries(mitm.actions)) {
        if (!isRecord(action)) {
          continue;
        }
        const headers = Array.isArray(action.inject_request_headers) ? action.inject_request_headers : [];
        const stripped = Array.isArray(action.strip_request_headers) ? action.strip_request_headers : [];
        const hasProxyAction = action.aws_sigv4 !== undefined || action.body_secret_substitution !== undefined;
        if (mitm.version === undefined && (hasProxyAction ||
          headers.some((header) => isRecord(header) && header.placeholder !== undefined))) {
          issues.push(runtimeIssue("network_mitm_version_required", path,
            "Scoped MITM actions require network.mitm.version = 2."));
        }
        if (!hasProxyAction && headers.length === 0 && stripped.length === 0) {
          issues.push(runtimeIssue("network_mitm_empty_action", `${path}.actions.${formatPathSegment(name)}`,
            "MITM actions must define at least one operation."));
        }
      }
    }
    if (isRecord(mitm.hooks)) {
      for (const [name, hook] of Object.entries(mitm.hooks)) {
        if (!isRecord(hook)) {
          continue;
        }
        for (const operation of ["aws_sigv4", "body_secret_substitution"] as const) {
          const count = Array.isArray(hook.action) ? hook.action.filter((name) =>
            typeof name === "string" && getPath(mitm, ["actions", name, operation]) !== undefined).length : 0;
          if (count > 1) {
            issues.push(runtimeIssue("network_mitm_duplicate_action", `${path}.hooks.${formatPathSegment(name)}.action`,
              `MITM hooks must select at most one ${operation} action.`));
          }
        }
        const hasOriginScope = [hook.schemes, hook.ports].some((items) => Array.isArray(items) && items.length > 0);
        if (mitm.version === undefined && hasOriginScope) {
          issues.push(runtimeIssue("network_mitm_version_required", path,
            "Scoped MITM hooks require network.mitm.version = 2."));
        }
        if (Array.isArray(hook.action) && hook.action.length === 0) {
          issues.push(runtimeIssue("network_mitm_empty_hook", `${path}.hooks.${formatPathSegment(name)}.action`,
            "MITM hook action must not be empty."));
        }
      }
    }
  }
  return issues;
}

function modelProviderIssues(parsed: unknown): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const providers = getPath(parsed, ["model_providers"]);
  if (!isRecord(providers)) {
    return issues;
  }

  const reserved = new Set(["ollama", "lmstudio"]);
  const bedrockProviders = new Set(["amazon-bedrock", "amazon-bedrock-runtime"]);
  for (const [name, value] of Object.entries(providers)) {
    const basePath = `model_providers.${formatPathSegment(name)}`;
    if (reserved.has(name)) {
      issues.push(
        runtimeIssue(
          "reserved_model_provider",
          basePath,
          "Built-in provider IDs cannot be overridden; use a custom provider name.",
        ),
      );
      continue;
    }
    if (!isRecord(value)) {
      continue;
    }
    if (name === "openai" || name === "gcp") {
      const allowed = name === "openai" ? ["model_catalog_url"] :
        ["base_url", "auth", "http_headers", "project_id", "location", "credential_file"];
      for (const [field, fieldValue] of Object.entries(value)) {
        if (!allowed.includes(field) && !isDefaultProviderField(field, fieldValue)) {
          issues.push(runtimeIssue(name === "openai" ? "reserved_model_provider" : "gcp_provider_override",
            `${basePath}.${field}`, `${name} only supports overriding ${allowed.join(", ")}.`));
        }
      }
      if (name === "openai") {
        if (typeof value.model_catalog_url === "string" && !validOpenAICatalogUrl(value.model_catalog_url)) {
          issues.push(runtimeIssue("invalid_openai_catalog_url", `${basePath}.model_catalog_url`,
            "OpenAI model catalog URLs require HTTPS and an allowed ChatGPT host; use a custom provider for other hosts."));
        }
        continue;
      }
      appendGcpCredentialIssues(issues, value, basePath);
    }
    issues.push(...gatewayOAuthIssues(value, basePath, bedrockProviders.has(name)));
    if (bedrockProviders.has(name)) {
      for (const [field, fieldValue] of Object.entries(value)) {
        const isDefaultField = isDefaultProviderField(field, fieldValue);
        const isSupportedOverride = ["base_url", "auth", "http_headers", "aws"].includes(
          field,
        );
        if (!isSupportedOverride && !isDefaultField) {
          issues.push(
            runtimeIssue(
              "amazon_bedrock_override",
              `${basePath}.${field}`,
              `${name} only supports overriding base_url, auth, http_headers, aws.profile, aws.region, aws.credential_export, and aws.auth_refresh.`,
            ),
          );
        }
      }
      appendAwsAuthIssues(issues, value, basePath);
      appendProviderAuthIssues(issues, value, basePath);
      continue;
    }
    if (name !== "gcp" && (typeof value.name !== "string" || value.name.trim() === "")) {
      issues.push(
        runtimeIssue(
          "model_provider_name_required",
          `${basePath}.name`,
          "Provider name must not be empty.",
        ),
      );
    }
    if (Object.prototype.hasOwnProperty.call(value, "aws")) {
      issues.push(
        runtimeIssue(
          "model_provider_aws_reserved",
          `${basePath}.aws`,
          "AWS authentication is only supported for amazon-bedrock or amazon-bedrock-runtime.",
        ),
      );
    }

    if (name !== "gcp" && value.name === "Google Cloud Vertex AI") {
      appendGcpCredentialIssues(issues, value, basePath);
    }
    appendProviderAuthIssues(issues, value, basePath);
  }
  return issues;
}

function isDefaultProviderField(field: string, value: unknown): boolean {
  return (field === "name" && value === "") ||
    (field === "wire_api" && value === "responses") ||
    (["requires_openai_auth", "supports_websockets", "supports_standalone_web_search"].includes(field) && value === false);
}

function validOpenAICatalogUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    const authority = value.match(/^https:\/\/([^/?#]+)/)?.[1];
    return authority !== undefined && !/[@%\s\\\u0080-\uffff]/.test(authority) &&
      !url.username && !url.password && !value.includes("#") && !/[\s\\]/.test(value) &&
      (["chatgpt.com", "chat.openai.com", "chatgpt-staging.com"].includes(host) ||
        host.endsWith(".chatgpt.com") || host.endsWith(".chatgpt-staging.com"));
  } catch {
    return false;
  }
}

function appendGcpCredentialIssues(issues: ConfigIssue[], provider: Record<string, unknown>, basePath: string): void {
  if (typeof provider.credential_file === "string" && !isAbsolute(provider.credential_file)) {
    issues.push(runtimeIssue("gcp_invalid_credential_file", `${basePath}.credential_file`,
      "GCP credential_file must be an absolute path."));
  }
}

function appendAwsAuthIssues(
  issues: ConfigIssue[],
  provider: Record<string, unknown>,
  basePath: string,
): void {
  const aws = provider.aws;
  if (!isRecord(aws)) {
    return;
  }

  for (const field of [
    "env_key",
    "experimental_bearer_token",
    "auth",
    "requires_openai_auth",
  ] as const) {
    if (
      Object.prototype.hasOwnProperty.call(provider, field) &&
      (field !== "requires_openai_auth" || provider[field] === true)
    ) {
      issues.push(
        runtimeIssue(
          "model_provider_aws_conflict",
          `${basePath}.${field}`,
          `${field} cannot be combined with AWS authentication.`,
        ),
      );
    }
  }

  const authRefresh = aws.auth_refresh;
  const credentialExport = aws.credential_export;
  if (isRecord(credentialExport)) {
    if (aws.profile !== undefined) {
      issues.push(runtimeIssue("model_provider_aws_export_conflict", `${basePath}.aws.credential_export`,
        "AWS credential export cannot be combined with aws.profile."));
    }
    if (!validCredentialExportCommand(credentialExport.command)) {
      issues.push(runtimeIssue("model_provider_aws_export_command", `${basePath}.aws.credential_export.command`,
        "AWS credential export requires an absolute path or a bare executable name."));
    }
  }
  if (isRecord(authRefresh) && authRefresh.command !== "aws") {
    issues.push(
      runtimeIssue(
        "model_provider_aws_refresh_command",
        `${basePath}.aws.auth_refresh.command`,
        "AWS auth refresh command must be aws.",
      ),
    );
  }
}

function appendProviderAuthIssues(
  issues: ConfigIssue[],
  provider: Record<string, unknown>,
  basePath: string,
): void {
  const auth = provider.auth;
  if (!isRecord(auth)) {
    return;
  }
  if (typeof auth.command !== "string" || auth.command.trim() === "") {
    issues.push(
      runtimeIssue(
        "model_provider_auth_command_required",
        `${basePath}.auth.command`,
        "Provider auth command must not be empty.",
      ),
    );
  }
  for (const field of [
    "env_key",
    "experimental_bearer_token",
    "requires_openai_auth",
  ] as const) {
    if (
      Object.prototype.hasOwnProperty.call(provider, field) &&
      (field !== "requires_openai_auth" || provider[field] === true)
    ) {
      issues.push(
        runtimeIssue(
          "model_provider_auth_conflict",
          `${basePath}.${field}`,
          `${field} cannot be combined with command-backed auth.`,
        ),
      );
    }
  }
}

function providerSelectionIssues(parsed: unknown): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const providers = getPath(parsed, ["model_providers"]);
  const builtInProviders = new Set([
    "openai",
    "ollama",
    "lmstudio",
    "amazon-bedrock",
    "amazon-bedrock-runtime",
    "gcp",
  ]);
  for (const field of ["model_provider", "oss_provider"] as const) {
    const provider = getPath(parsed, [field]);
    if (typeof provider !== "string") {
      continue;
    }
    if (provider === "ollama-chat") {
      issues.push(
        runtimeIssue(
          "removed_model_provider",
          field,
          "ollama-chat was removed; use ollama.",
        ),
      );
      continue;
    }
    if (
      !builtInProviders.has(provider) &&
      (!isRecord(providers) || !Object.prototype.hasOwnProperty.call(providers, provider))
    ) {
      issues.push(
        runtimeIssue(
          "unknown_model_provider",
          field,
          `Model provider ${JSON.stringify(provider)} is not defined.`,
        ),
      );
    }
  }
  return issues;
}

function runtimeIssue(code: string, path: string, message: string): ConfigIssue {
  return { severity: "error", code, path, message };
}

function formatPathSegment(segment: string): string {
  return /^[A-Za-z0-9_-]+$/.test(segment) ? segment : JSON.stringify(segment);
}

function jsonPointerToPath(pointer: string): string {
  return jsonPointerSegments(pointer).join(".");
}

function jsonPointerSegments(pointer: string): string[] {
  return pointer
    .split("/")
    .slice(1)
    .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
}

function inspectionFromIssues(issues: ConfigIssue[]): ConfigInspection {
  return {
    valid: issues.every((issue) => issue.severity !== "error"),
    clean: issues.length === 0,
    issues,
  };
}

function deduplicateIssues(issues: ConfigIssue[]): ConfigIssue[] {
  const seen = new Set<string>();
  return issues.filter((issue) => {
    const key = `${issue.code}\u0000${issue.path}\u0000${issue.message}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function getPath(value: unknown, path: string[]): unknown {
  let current = value;
  for (const segment of path) {
    if (!isRecord(current) || !Object.prototype.hasOwnProperty.call(current, segment)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

function hasPath(value: unknown, path: string[]): boolean {
  let current = value;
  for (const segment of path) {
    if (!isRecord(current) || !Object.prototype.hasOwnProperty.call(current, segment)) {
      return false;
    }
    current = current[segment];
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
