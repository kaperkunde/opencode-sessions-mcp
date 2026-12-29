import type { PermissionMode } from "./opencode/settings.ts"

/**
 * Everything the service reads from its environment, checked once at
 * start. A bad value stops it with a message that names the variable,
 * never its value. None of these reach opencode or the agent's shell:
 * opencode is started with an environment of its own (process.ts).
 */
export type Config = {
  /** The OpenAI-compatible base URL, as `…/v1` (ORQ: https://my.orq.ai/v3/router). */
  gatewayBaseUrl: string
  /** Sent as `Authorization: Bearer …` by the egress proxy only. */
  gatewayApiKey?: string
  /** A model id as the gateway names it (`openai/gpt-5.4-mini` on ORQ). */
  defaultModel: string
  /** Models to list besides what the gateway's /models answers. */
  extraModels: string[]
  /** Whether opencode asks the gateway's /models for the rest. */
  discoverModels: boolean
  /** What opencode asks before (settings.ts permissionRules). */
  permissionMode: PermissionMode
  /** owner/name: cloned once at start, so the first session is quick. */
  workspaceRepo?: string
  /** The volume: workspaces, opencode's data, this service's state. */
  dataDir: string
  opencodeBin: string
  host: string
  port: number
  path: string
  /** The bearer token every MCP request must send, when set. */
  authToken?: string
  /** Host header values accepted besides loopback. */
  allowedHosts: string[]
  /** The user opencode (and so the agent's shell) runs as, when started as root. */
  agentUid: number
  /** The user this server goes on as, when started as root. */
  serviceUid: number
}

export class ConfigError extends Error {
  override name = "ConfigError"
}

type Env = Record<string, string | undefined>

function trimmed(env: Env, name: string): string | undefined {
  const value = env[name]?.trim()
  return value ? value : undefined
}

/** A gateway model id: provider/model and the like, nothing a config could misread. */
export const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/
const REPO =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/

function uid(env: Env, name: string, fallback: number): number {
  const value = Number(trimmed(env, name) ?? fallback)
  if (!Number.isInteger(value) || value < 1 || value > 2 ** 31 - 2)
    throw new ConfigError(`${name} is a user id (a whole number above 0).`)
  return value
}

export function loadConfig(env: Env = process.env): Config {
  const base = trimmed(env, "GATEWAY_BASE_URL")
  if (!base)
    throw new ConfigError(
      "GATEWAY_BASE_URL is not set: the OpenAI-compatible address, such as https://my.orq.ai/v3/router or http://ollama:11434/v1.",
    )
  let url: URL
  try {
    url = new URL(base)
  } catch {
    throw new ConfigError("GATEWAY_BASE_URL is an http(s) address.")
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new ConfigError(
      "GATEWAY_BASE_URL is an http(s) address with no user, query or fragment.",
    )

  const defaultModel = trimmed(env, "DEFAULT_MODEL")
  if (!defaultModel || !MODEL_ID.test(defaultModel))
    throw new ConfigError(
      "DEFAULT_MODEL is a model id as the gateway names it, such as openai/gpt-5.4-mini.",
    )
  const extraModels = (trimmed(env, "MODELS") ?? "")
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean)
  if (extraModels.some((m) => !MODEL_ID.test(m)))
    throw new ConfigError("MODELS is a comma-separated list of model ids.")

  const discovery = trimmed(env, "DISCOVER_MODELS") ?? "on"
  if (discovery !== "on" && discovery !== "off")
    throw new ConfigError("DISCOVER_MODELS is on or off.")

  const permissionMode = trimmed(env, "PERMISSION_MODE") ?? "edits"
  if (
    permissionMode !== "ask" &&
    permissionMode !== "edits" &&
    permissionMode !== "auto"
  )
    throw new ConfigError("PERMISSION_MODE is ask, edits or auto.")

  const workspaceRepo = trimmed(env, "WORKSPACE_REPO")
  if (workspaceRepo !== undefined && !REPO.test(workspaceRepo))
    throw new ConfigError("WORKSPACE_REPO is a GitHub repository, owner/name.")

  const dataDir = trimmed(env, "DATA_DIR") ?? "/data"
  if (!dataDir.startsWith("/") || dataDir.includes(".."))
    throw new ConfigError("DATA_DIR is an absolute path.")

  const opencodeBin = trimmed(env, "OPENCODE_BIN") ?? "/usr/local/bin/opencode"
  if (!/^\/[A-Za-z0-9._/-]+$/.test(opencodeBin))
    throw new ConfigError("OPENCODE_BIN is an absolute path.")

  const port = Number(trimmed(env, "MCP_PORT") ?? "8080")
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new ConfigError("MCP_PORT is a port number.")

  const path = trimmed(env, "MCP_PATH") ?? "/mcp"
  if (!/^\/[A-Za-z0-9._~-]+$/.test(path))
    throw new ConfigError("MCP_PATH is a path such as /mcp.")

  const authToken = trimmed(env, "MCP_AUTH_TOKEN")
  if (authToken !== undefined && authToken.length < 16)
    throw new ConfigError("MCP_AUTH_TOKEN is at least 16 characters.")
  const auth = trimmed(env, "MCP_AUTH")
  if (auth !== undefined && auth !== "off")
    throw new ConfigError("MCP_AUTH is off, or left unset.")
  if (authToken === undefined && auth !== "off")
    throw new ConfigError(
      "MCP_AUTH_TOKEN is not set: set it to a long random secret (PCP sends it for you), or set MCP_AUTH=off to serve the tools without one.",
    )
  if (authToken !== undefined && auth === "off")
    throw new ConfigError(
      "MCP_AUTH=off and MCP_AUTH_TOKEN are both set: choose one.",
    )

  const allowedHosts = (trimmed(env, "MCP_ALLOWED_HOSTS") ?? "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean)

  const agentUid = uid(env, "AGENT_UID", 10002)
  const serviceUid = uid(env, "SERVICE_UID", 10001)
  if (agentUid === serviceUid)
    throw new ConfigError("AGENT_UID and SERVICE_UID are different users.")

  return {
    gatewayBaseUrl: url.href.replace(/\/+$/, ""),
    gatewayApiKey: trimmed(env, "GATEWAY_API_KEY"),
    defaultModel,
    extraModels,
    discoverModels: discovery === "on",
    permissionMode,
    workspaceRepo,
    dataDir,
    opencodeBin,
    host: trimmed(env, "MCP_HOST") ?? "0.0.0.0",
    port,
    path,
    authToken,
    allowedHosts,
    agentUid,
    serviceUid,
  }
}
