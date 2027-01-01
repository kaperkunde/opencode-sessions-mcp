/**
 * opencode's configuration, written by this server at every start (and when
 * the models change while it runs, model-changes.ts) and read-only to opencode's user (`/etc/opencode/opencode.json`, opencode's
 * system config, which wins over every other place; or, when not started
 * as root, a file named by OPENCODE_CONFIG). A repository's own
 * opencode.json is not read at all (OPENCODE_DISABLE_PROJECT_CONFIG), so
 * a cloned repository cannot loosen the rules or add a plugin.
 *
 * It holds no secret: each provider's address is the egress proxy on
 * 127.0.0.1 and its key a placeholder (proxy.ts adds the real one), and the
 * `pcp` MCP server's address is the proxy too (it adds the token), as is the
 * `session` one's, which this server answers itself (session-tools.ts). The
 * models are the catalogue's (catalogue.ts), with their prices, so that
 * opencode counts each session's cost; opencode discovers none itself.
 */

import type { CatalogueModel } from "./catalogue.ts"

export type PermissionMode = "ask" | "edits" | "auto"

export { MAIN_PROVIDER as PROVIDER_ID } from "../models.ts"
import { MAIN_PROVIDER } from "../models.ts"

export type SettingsInput = {
  /** Each gateway's provider, its name and its address on the proxy. */
  providers: { providerID: string; name: string; baseUrl: string }[]
  /** opencode's ref of the default model. */
  defaultModel: { providerID: string; id: string }
  models: CatalogueModel[]
  permissionMode: PermissionMode
  /** PCP's address on the proxy, when PCP is configured. */
  pcpUrl?: string
  /** The address of the sessions' own tools (session-tools.ts). */
  sessionToolsUrl?: string
}

type Rule = {
  action: string
  resource: string
  effect: "allow" | "ask" | "deny"
}

/**
 * The MCP server's name in opencode's config. opencode names its tools, and
 * their permission actions, `<server>_<tool>` (`pcp_execute_read`).
 */
export const PCP_SERVER = "pcp"
/** The sessions' own tools, as `session_add_repository`. */
export const SESSION_SERVER = "session"
/** PCP's tools that only read: not asked about in `ask` mode. */
const PCP_READ_TOOLS = ["search", "execute_read", "run_read"]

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
  // PCP's tools. In `edits` mode opencode asks about none of them (its base
  // policy allows them): PCP is the gate, deciding per token what may run
  // and asking its owner itself. `ask` mode asks before all but the reading
  // ones.
  if (mode === "ask") {
    rules.push({ action: "edit", resource: "*", effect: "ask" })
    rules.push({ action: `${PCP_SERVER}_*`, resource: "*", effect: "ask" })
    for (const tool of PCP_READ_TOOLS)
      rules.push({
        action: `${PCP_SERVER}_${tool}`,
        resource: "*",
        effect: "allow",
      })
    // It runs the environment's setup script.
    rules.push({
      action: `${SESSION_SERVER}_add_repository`,
      resource: "*",
      effect: "ask",
    })
  }
  // A side question (/btw) gets a `handoff` tool that writes into the main
  // conversation once its user approves; side questions here only answer.
  rules.push({ action: "handoff", resource: "*", effect: "deny" })
  return rules
}

function modelEntry(m: CatalogueModel): Record<string, unknown> {
  return {
    name: m.label,
    capabilities: {
      tools: true,
      input: m.vision ? ["text", "image"] : ["text"],
      output: ["text"],
    },
    limit: { context: m.context, output: m.output },
    ...(m.price
      ? { cost: { input: m.price.input, output: m.price.output } }
      : {}),
  }
}

export function opencodeSettings(
  input: SettingsInput,
): Record<string, unknown> {
  const providers: Record<string, unknown> = {}
  for (const p of input.providers) {
    const models: Record<string, unknown> = {}
    for (const m of input.models)
      if (m.providerID === p.providerID) models[m.model] = modelEntry(m)
    providers[p.providerID] = {
      name: p.name,
      package: "@opencode/ai/providers/openai-compatible",
      settings: {
        baseURL: p.baseUrl,
        // The proxy drops it and sends the real key.
        apiKey: "placeholder-the-proxy-adds-the-key",
      },
      models,
    }
  }
  const servers: Record<string, unknown> = {}
  for (const [name, url] of [
    // The proxy adds the token: no header, no sign-in here.
    [PCP_SERVER, input.pcpUrl],
    [SESSION_SERVER, input.sessionToolsUrl],
  ] as const)
    if (url)
      servers[name] = {
        type: "remote",
        url,
        oauth: false,
        // Each tool its own tool, so that the rules above and a
        // permission prompt's input are that call's; by default
        // opencode wraps MCP tools in one that runs code.
        codemode: false,
      }
  return {
    $schema: "https://opencode.ai/config.json",
    update: "disable",
    share: "disabled",
    model: `${input.defaultModel.providerID}/${input.defaultModel.id}`,
    providers,
    permissions: permissionRules(input.permissionMode),
    ...(Object.keys(servers).length ? { mcp: { servers } } : {}),
    // Only the gateways: no other provider opencode would find on its own
    // (its free models, a cloud's credential chain).
    policies: [
      { action: "provider.use", resource: "*", effect: "deny" },
      {
        action: "provider.use",
        resource: `${MAIN_PROVIDER}*`,
        effect: "allow",
      },
    ],
  }
}
