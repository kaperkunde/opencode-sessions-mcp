/**
 * opencode's configuration, written by this server at every start and
 * read-only to opencode's user (`/etc/opencode/opencode.json`, opencode's
 * system config, which wins over every other place; or, when not started
 * as root, a file named by OPENCODE_CONFIG). A repository's own
 * opencode.json is not read at all (OPENCODE_DISABLE_PROJECT_CONFIG), so
 * a cloned repository cannot loosen the rules or add a plugin.
 *
 * It holds no secret: the provider's address is the egress proxy on
 * 127.0.0.1 and its key a placeholder (proxy.ts adds the real one).
 */

export type PermissionMode = "ask" | "edits" | "auto"

export const PROVIDER_ID = "gateway"

export type SettingsInput = {
  proxyBaseUrl: string
  defaultModel: string
  extraModels: string[]
  discoverModels: boolean
  permissionMode: PermissionMode
}

type Rule = {
  action: string
  resource: string
  effect: "allow" | "ask" | "deny"
}

/**
 * The rules after opencode's own base policy (everything allowed, `.env`
 * reads asked). The last matching rule wins, so these come last.
 */
export function permissionRules(mode: PermissionMode): Rule[] {
  const rules: Rule[] = []
  if (mode !== "auto") {
    rules.push({ action: "shell", resource: "*", effect: "ask" })
    rules.push({ action: "webfetch", resource: "*", effect: "ask" })
    rules.push({ action: "websearch", resource: "*", effect: "ask" })
    rules.push({ action: "external_directory", resource: "*", effect: "ask" })
  }
  if (mode === "ask")
    rules.push({ action: "edit", resource: "*", effect: "ask" })
  // A side question (/btw) gets a `handoff` tool that writes into the main
  // conversation once its user approves; side questions here only answer.
  rules.push({ action: "handoff", resource: "*", effect: "deny" })
  return rules
}

export function opencodeSettings(
  input: SettingsInput,
): Record<string, unknown> {
  const models: Record<string, unknown> = {}
  for (const id of [input.defaultModel, ...input.extraModels])
    models[id] = { name: id, capabilities: { tools: true } }
  return {
    $schema: "https://opencode.ai/config.json",
    update: "disable",
    share: "disabled",
    model: `${PROVIDER_ID}/${input.defaultModel}`,
    providers: {
      [PROVIDER_ID]: {
        name: "Gateway",
        package: "@opencode/ai/providers/openai-compatible",
        settings: {
          baseURL: input.proxyBaseUrl,
          // The proxy drops it and sends the real key.
          apiKey: "placeholder-the-proxy-adds-the-key",
        },
        ...(input.discoverModels ? { discovery: { format: "openai" } } : {}),
        models,
      },
    },
    permissions: permissionRules(input.permissionMode),
    // Only the gateway: no other provider opencode would find on its own
    // (its free models, a cloud's credential chain).
    policies: [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: `${PROVIDER_ID}*`, effect: "allow" },
    ],
  }
}
