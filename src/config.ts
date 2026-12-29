import { MODEL_ID } from "@kaperkunde/agent-sessions"

import type { PermissionMode } from "./opencode/settings.ts"

/**
 * Everything the service reads from its environment, checked once at
 * start. A bad value stops it with a message that names the variable,
 * never its value. None of these reach opencode or the agent's shell:
 * opencode is started with an environment of its own (process.ts).
 */
export type Gateway = {
  /**
   * Its name: the main gateway's is GATEWAY_NAME (or "gateway"); another's
   * is the prefix of its models' ids (`featherless/moonshotai/Kimi-K3`).
   */
  name: string
  /** The OpenAI-compatible base URL, as `…/v1` (ORQ: https://my.orq.ai/v3/router). */
  baseUrl: string
  /** Sent as `Authorization: Bearer …` by the egress proxy only. */
  apiKey?: string
  /** Models listed whatever its /models says, as the gateway names them. */
  models: string[]
  /** Whether its /models adds the rest (tool-capable ones, where it says). */
  discover: boolean
}

/** USD per million tokens. */
export type Price = { input: number; output: number }

/** A model's context window and longest answer, in tokens. */
export type Limits = { context: number; output?: number }

/** A remote MCP server (PCP) that sessions get as the `pcp` server. */
export type Pcp = {
  /** Its streamable HTTP address; the only one the token is sent to. */
  url: string
  /** Sent as `Authorization: Bearer …` by the egress proxy only. */
  token: string
}

export type Config = {
  /** The main gateway first, then GATEWAY2… in order. */
  gateways: Gateway[]
  /**
   * The model new sessions use, as callers name it: a main-gateway model
   * as that gateway names it (`openai/gpt-5.4-mini` on ORQ), another
   * gateway's with its name in front (`featherless/moonshotai/Kimi-K3`).
   */
  defaultModel: string
  /** Prices from PRICES, by the id callers use; they win over a gateway's. */
  prices: Record<string, Price>
  /** Limits from MODEL_LIMITS, by the id callers use; they win over a gateway's. */
  limits: Record<string, Limits>
  /** Whether each model is tried with one small tool call at start. */
  probeModels: boolean
  /** What opencode asks before (settings.ts permissionRules). */
  permissionMode: PermissionMode
  /** PCP's tools for sessions, when PCP_MCP_URL and PCP_MCP_TOKEN are set. */
  pcp?: Pcp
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

const REPO =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/

function uid(env: Env, name: string, fallback: number): number {
  const value = Number(trimmed(env, name) ?? fallback)
  if (!Number.isInteger(value) || value < 1 || value > 2 ** 31 - 2)
    throw new ConfigError(`${name} is a user id (a whole number above 0).`)
  return value
}

/** A gateway's name: lower case, as a model id's first part. */
export const GATEWAY_NAME = /^[a-z][a-z0-9-]{0,30}$/
/** How many gateways besides the main one: GATEWAY2 … GATEWAY4. */
export const MORE_GATEWAYS = 3

function baseUrl(env: Env, name: string, example: string): string {
  const base = trimmed(env, name)
  if (!base)
    throw new ConfigError(
      `${name} is not set: the OpenAI-compatible address, such as ${example}.`,
    )
  let url: URL
  try {
    url = new URL(base)
  } catch {
    throw new ConfigError(`${name} is an http(s) address.`)
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new ConfigError(
      `${name} is an http(s) address with no user, query or fragment.`,
    )
  return url.href.replace(/\/+$/, "")
}

/** PCP_MCP_URL and PCP_MCP_TOKEN: both or neither. */
function pcp(env: Env): Pcp | undefined {
  const address = trimmed(env, "PCP_MCP_URL")
  const token = trimmed(env, "PCP_MCP_TOKEN")
  if (address === undefined && token === undefined) return undefined
  if (address === undefined)
    throw new ConfigError(
      "PCP_MCP_TOKEN is set but PCP_MCP_URL is not: set both, or neither.",
    )
  if (token === undefined)
    throw new ConfigError(
      "PCP_MCP_URL is set but PCP_MCP_TOKEN is not: set both, or neither.",
    )
  let url: URL
  try {
    url = new URL(address)
  } catch {
    throw new ConfigError("PCP_MCP_URL is an https address.")
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new ConfigError(
      "PCP_MCP_URL is an https address with no user, query or fragment.",
    )
  // What an HTTP header can carry: no spaces or control characters.
  if (!/^[\x21-\x7e]+$/.test(token))
    throw new ConfigError("PCP_MCP_TOKEN is a token with no spaces in it.")
  return { url: url.href, token }
}

function modelList(env: Env, name: string): string[] {
  const models = (trimmed(env, name) ?? "")
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean)
  if (models.some((m) => !MODEL_ID.test(m)))
    throw new ConfigError(`${name} is a comma-separated list of model ids.`)
  return [...new Set(models)]
}

function onOff(env: Env, name: string, fallback: "on" | "off"): boolean {
  const value = trimmed(env, name) ?? fallback
  if (value !== "on" && value !== "off")
    throw new ConfigError(`${name} is on or off.`)
  return value === "on"
}

const PRICE = /^([0-9]+(?:\.[0-9]+)?)\/([0-9]+(?:\.[0-9]+)?)$/

/** PRICES: `<model id>=<input>/<output>` per million tokens, comma-separated. */
function prices(env: Env): Record<string, Price> {
  const out: Record<string, Price> = {}
  for (const entry of (trimmed(env, "PRICES") ?? "").split(",")) {
    if (!entry.trim()) continue
    const at = entry.lastIndexOf("=")
    const id = entry.slice(0, at).trim()
    const price = PRICE.exec(entry.slice(at + 1).trim())
    if (at < 1 || !MODEL_ID.test(id) || !price)
      throw new ConfigError(
        "PRICES is a comma-separated list of <model id>=<input>/<output> in USD per million tokens, such as openai/gpt-5.4-mini=0.25/2.",
      )
    out[id] = { input: Number(price[1]), output: Number(price[2]) }
  }
  return out
}

const LIMITS = /^([0-9]{3,8})(?:\/([0-9]{2,7}))?$/

/** MODEL_LIMITS: `<model id>=<context>/<output>` in tokens, comma-separated. */
function limits(env: Env): Record<string, Limits> {
  const out: Record<string, Limits> = {}
  for (const entry of (trimmed(env, "MODEL_LIMITS") ?? "").split(",")) {
    if (!entry.trim()) continue
    const at = entry.lastIndexOf("=")
    const id = entry.slice(0, at).trim()
    const m = LIMITS.exec(entry.slice(at + 1).trim())
    const context = Number(m?.[1])
    const output = m?.[2] ? Number(m[2]) : undefined
    if (
      at < 1 ||
      !MODEL_ID.test(id) ||
      !m ||
      context < 1024 ||
      (output !== undefined && (output < 16 || output >= context))
    )
      throw new ConfigError(
        "MODEL_LIMITS is a comma-separated list of <model id>=<context>/<output> in tokens, the output less than the context, such as featherless/AskVenice/venice-uncensored=32768/4096 (the output may be left out).",
      )
    out[id] = output === undefined ? { context } : { context, output }
  }
  return out
}

export function loadConfig(env: Env = process.env): Config {
  const main: Gateway = {
    name: trimmed(env, "GATEWAY_NAME") ?? "gateway",
    baseUrl: baseUrl(
      env,
      "GATEWAY_BASE_URL",
      "https://my.orq.ai/v3/router or http://ollama:11434/v1",
    ),
    apiKey: trimmed(env, "GATEWAY_API_KEY"),
    models: modelList(env, "MODELS"),
    discover: onOff(env, "DISCOVER_MODELS", "on"),
  }
  if (!GATEWAY_NAME.test(main.name))
    throw new ConfigError(
      "GATEWAY_NAME is a short lower-case name, such as orq.",
    )
  const gateways = [main]
  for (let n = 2; n <= MORE_GATEWAYS + 1; n++) {
    const prefix = `GATEWAY${n}`
    const set = ["NAME", "BASE_URL", "API_KEY", "MODELS", "DISCOVER"].filter(
      (part) => trimmed(env, `${prefix}_${part}`) !== undefined,
    )
    if (set.length === 0) continue
    const name = trimmed(env, `${prefix}_NAME`)
    if (!name || !GATEWAY_NAME.test(name))
      throw new ConfigError(
        `${prefix}_NAME is a short lower-case name, such as featherless: its models' ids start with it.`,
      )
    if (gateways.some((g) => g.name === name))
      throw new ConfigError(`${prefix}_NAME is the name of another gateway.`)
    gateways.push({
      name,
      baseUrl: baseUrl(
        env,
        `${prefix}_BASE_URL`,
        "https://api.featherless.ai/v1",
      ),
      apiKey: trimmed(env, `${prefix}_API_KEY`),
      models: modelList(env, `${prefix}_MODELS`),
      discover: onOff(env, `${prefix}_DISCOVER`, "off"),
    })
  }

  const defaultModel = trimmed(env, "DEFAULT_MODEL")
  if (!defaultModel || !MODEL_ID.test(defaultModel))
    throw new ConfigError(
      "DEFAULT_MODEL is a model id as the gateway names it, such as openai/gpt-5.4-mini (another gateway's with its name in front, such as featherless/moonshotai/Kimi-K3).",
    )
  // A main-gateway model whose first part is another gateway's name would
  // go to that gateway: refuse the clash rather than guess.
  for (const g of gateways.slice(1))
    for (const id of main.models)
      if (id.split("/")[0] === g.name)
        throw new ConfigError(
          `MODELS has ${id}, whose first part is the name of another gateway (${g.name}): rename that gateway.`,
        )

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
    gateways,
    defaultModel,
    prices: prices(env),
    limits: limits(env),
    probeModels: onOff(env, "PROBE_MODELS", "off"),
    permissionMode,
    pcp: pcp(env),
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
