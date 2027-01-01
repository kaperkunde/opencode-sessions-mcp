import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http"
type AddressInfo = { port: number }
import { Readable, type Transform } from "node:stream"

import { sendWebResponse, toWebRequest } from "../http.ts"
import type { Logger } from "../log.ts"
import { USER_AGENT } from "../version.ts"
import { jsonToolList, sseToolList } from "./tool-list.ts"

/**
 * The gateway keys never enter opencode. Each of opencode's providers
 * points at this proxy on 127.0.0.1 with a placeholder key: the main
 * gateway at `/v1`, another at `/g/<name>/v1`. The proxy drops whatever
 * authorization opencode sent, adds `Authorization: Bearer <key>` of the
 * gateway the path names and passes the request on to it, streaming both
 * ways.
 *
 * Why: everything in opencode's environment and config reaches the
 * agent's shell (its tools run as opencode's user, with its environment),
 * so a key there is a key the model can print. Here it lives only in this
 * process, which runs as another user once started (process.ts).
 *
 * The agent can still send requests through the proxy (it is loopback,
 * and opencode's config names it): it can spend, never read the key. Only
 * the OpenAI-compatible routes opencode uses pass (and a model's own
 * record, for the catalogue); nothing else does.
 *
 * The PCP token stays here the same way. With PCP configured, opencode's
 * `pcp` MCP server is `/pcp/mcp` on this proxy, which passes MCP's
 * streamable HTTP (POST, GET, DELETE, streamed answers) to the one
 * configured address with the token added. Nothing the caller sends chooses
 * the host or path, and a redirect is not followed. As with a gateway, the
 * agent can send requests through it, never read the token. One thing is
 * changed on the way: a `tools/list` answer's schemas are made plain objects,
 * which some models require (tool-schema.ts).
 *
 * The sessions' own tools (session-tools.ts) are on this loopback server too,
 * at `/session/mcp`: answered here, they go nowhere.
 *
 * A refusal (401, 402, 403, 429) is answered in this proxy's own words,
 * naming the gateway, so that the session and its caller read which
 * gateway refused and why, never the gateway's text.
 *
 * What it keeps per gateway, in memory only: the last status it answered,
 * its last refusal, and the rate-limit headers it sent (ORQ's
 * `X-RateLimit-*`), for usage and status.
 */

const ROUTES = new Set([
  "GET /models",
  "POST /chat/completions",
  "POST /responses",
  "POST /completions",
])
/** One model's record (`GET /models/<id>`), as Featherless serves it. */
const MODEL_RECORD = /^\/models\/[A-Za-z0-9][A-Za-z0-9._:@+/-]{0,199}$/
const MAX_REQUEST_BYTES = 32 * 1024 * 1024
const MAX_REFUSAL_BYTES = 64 * 1024
const UPSTREAM_TIMEOUT_MS = 15 * 60_000
const PASS_REQUEST = ["content-type", "accept"]
// Not content-encoding: fetch hands the body over decoded.
const PASS_RESPONSE =
  /^(content-type|retry-after|x-request-id|x-ratelimit-[a-z0-9-]+)$/

/** The one path of the MCP route. */
const MCP_PATH = "/pcp/mcp"
/** The sessions' own tools, answered by this server itself. */
const SESSION_TOOLS_PATH = "/session/mcp"
const MCP_METHODS = new Set(["POST", "GET", "DELETE"])
/** How long for PCP's answer to begin; a stream then lasts as long as it does. */
const MCP_ANSWER_TIMEOUT_MS = 15 * 60_000
/** MCP's own headers (session id, protocol version, method, name) and these. */
const MCP_REQUEST_HEADERS =
  /^(content-type|accept|last-event-id|mcp-[a-z0-9-]+)$/
const MCP_RESPONSE_HEADERS =
  /^(content-type|cache-control|retry-after|allow|mcp-[a-z0-9-]+)$/

export type ProxiedMcp = { url: string; token: string }

export type GatewayState = {
  lastStatus: number | null
  lastAt: number | null
  rateLimit: Record<string, string>
  /** When the rate-limit headers above were heard. */
  rateLimitAt: number | null
  /** Its last refusal, until it answers well again. */
  refusal?: { status: number; at: number; retryAfter: number | null } | null
}

export type ProxiedGateway = { name: string; baseUrl: string; apiKey?: string }

export type EgressProxy = {
  /** The main gateway as opencode's provider is told: `http://127.0.0.1:<port>/v1`. */
  baseUrl: string
  /** Any gateway's: `/v1` for the main one, `/g/<name>/v1` for another. */
  baseUrlOf(name: string): string
  /** The MCP server's address as opencode is told; undefined without one. */
  mcpUrl?: string
  /** The sessions' own tools, as opencode is told; undefined without them. */
  sessionToolsUrl?: string
  /** The main gateway's state. */
  state: GatewayState
  states: Map<string, GatewayState>
  /**
   * This server's own request to a gateway (the catalogue's: its model
   * list, a model's record, a probe), with its key; JSON both ways,
   * bounded. Never a route outside the proxy's own.
   */
  call(
    name: string,
    method: "GET" | "POST",
    route: string,
    options?: { body?: unknown; timeoutMs?: number; maxBytes?: number },
  ): Promise<{ status: number; json: unknown; retryAfter?: number | null }>
  close(): Promise<void>
}

/** Retry-After in seconds, given as seconds or as a date. */
function retryAfterOf(value: string | null): number | null {
  if (!value) return null
  const seconds = Number(value)
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds : null
  const date = Date.parse(value)
  return Number.isNaN(date) ? null : Math.max(0, (date - Date.now()) / 1000)
}

/** opencode's own user agent where it sent one, else this server's. */
function userAgent(req: IncomingMessage): string {
  const agent = req.headers["user-agent"]
  return typeof agent === "string" && agent && !/^(node|undici)\b/i.test(agent)
    ? agent.slice(0, 200)
    : USER_AGENT
}

/** The request's body as a stream, cut off past the limit. */
function bodyOf(req: IncomingMessage): ReadableStream {
  let size = 0
  return Readable.toWeb(
    req.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_REQUEST_BYTES) req.destroy()
    }),
  ) as ReadableStream
}

/** The request's body, whole, within the limit. */
async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_REQUEST_BYTES) throw new Error("too long")
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks)
}

/** Whether a JSON-RPC message (or batch) asks for the list of tools. */
function asksForTools(body: Buffer): boolean {
  // Cheap first: most messages are tool calls, some of them large.
  if (!body.includes("tools/list") && !body.includes("tools\\/list"))
    return false
  try {
    const message = JSON.parse(body.toString("utf8")) as unknown
    return (Array.isArray(message) ? message : [message]).some(
      (m) => (m as { method?: unknown } | null)?.method === "tools/list",
    )
  } catch {
    return false
  }
}

/** The answer's body, passed on as it comes, through `rewrite` if given. */
function pipeBody(
  response: Response,
  res: ServerResponse,
  rewrite?: Transform,
) {
  if (!response.body) {
    res.end()
    return
  }
  const stream = Readable.fromWeb(
    response.body as import("node:stream/web").ReadableStream,
  )
  res.on("close", () => stream.destroy())
  stream.on("error", () => res.destroy())
  if (rewrite) stream.pipe(rewrite).pipe(res)
  else stream.pipe(res)
}

/** A refusal in plain words, naming the gateway. */
export function refusalText(name: string, status: number): string {
  switch (status) {
    case 401:
    case 403:
      return `The gateway ${name} refused its key (${status}): check its API key on the service's page in PCP.`
    case 402:
      return `The gateway ${name} is out of credit (402): add credit there, or switch to another model.`
    case 429:
      return `The gateway ${name} answered 429: a rate limit, a concurrency limit or a budget is spent. Try again later, or switch to another model.`
    default:
      return `The gateway ${name} failed (${status}).`
  }
}

const REFUSALS = new Set([401, 402, 403, 429])

/** The gateway's own short error code, when it is one ("insufficient_quota"). */
async function codeOf(response: Response): Promise<string | null> {
  try {
    const reader = response.body?.getReader()
    if (!reader) return null
    let text = ""
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      text += Buffer.from(value).toString("utf8")
      if (text.length > MAX_REFUSAL_BYTES) {
        await reader.cancel()
        return null
      }
    }
    const error = (
      JSON.parse(text) as { error?: { code?: unknown; type?: unknown } }
    ).error
    const code = error?.code ?? error?.type
    return typeof code === "string" && /^[a-z][a-z0-9_.-]{0,48}$/i.test(code)
      ? code
      : null
  } catch {
    return null
  }
}

export async function startEgressProxy(options: {
  gateways: ProxiedGateway[]
  mcp?: ProxiedMcp
  /** Answers the sessions' own tools (session-tools.ts). */
  sessionTools?: (request: Request) => Promise<Response>
  logger: Logger
}): Promise<EgressProxy> {
  const gateways = options.gateways.map((g) => ({
    ...g,
    baseUrl: g.baseUrl.replace(/\/+$/, ""),
  }))
  if (gateways.length === 0) throw new Error("no gateway")
  const states = new Map<string, GatewayState>()
  for (const g of gateways)
    states.set(g.name, {
      lastStatus: null,
      lastAt: null,
      rateLimit: {},
      rateLimitAt: null,
      refusal: null,
    })

  /** The gateway a path is for, and the route on it. */
  function routeOf(
    path: string,
  ): { gateway: (typeof gateways)[number]; route: string } | null {
    if (path.startsWith("/v1/"))
      return { gateway: gateways[0]!, route: path.slice(3) }
    const m = /^\/g\/([a-z][a-z0-9-]{0,30})\/v1(\/.*)$/.exec(path)
    const gateway = m ? gateways.find((g) => g.name === m[1]) : undefined
    return gateway ? { gateway, route: m![2]! } : null
  }

  /** opencode's `pcp` MCP server: to the configured address and nowhere else. */
  async function forwardMcp(
    mcp: ProxiedMcp,
    req: IncomingMessage,
    res: ServerResponse,
  ) {
    const method = req.method ?? ""
    if (!MCP_METHODS.has(method)) {
      res.writeHead(405, { allow: "GET, POST, DELETE" }).end()
      return
    }
    if (Number(req.headers["content-length"] ?? 0) > MAX_REQUEST_BYTES) {
      res.writeHead(413).end()
      return
    }
    const headers = new Headers()
    for (const [name, value] of Object.entries(req.headers))
      if (MCP_REQUEST_HEADERS.test(name) && typeof value === "string")
        headers.set(name, value)
    headers.set("user-agent", userAgent(req))
    headers.set("authorization", `Bearer ${mcp.token}`)
    // A tools/list answer is the one thing rewritten, so a request is read
    // whole to see whether it asks for one.
    let body: Buffer | undefined
    if (method === "POST") {
      const read = await readBody(req).catch(() => null)
      if (read === null) {
        res.destroy()
        return
      }
      body = read
    }
    // A stream resumed by GET may bring a list's answer again.
    const lists = body
      ? asksForTools(body)
      : method === "GET" && headers.has("last-event-id")
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), MCP_ANSWER_TIMEOUT_MS)
    timer.unref()
    res.on("close", () => abort.abort())
    try {
      const response = await fetch(mcp.url, {
        method,
        headers,
        body,
        redirect: "error",
        signal: abort.signal,
      } as RequestInit)
      clearTimeout(timer)
      const out: Record<string, string> = {}
      response.headers.forEach((value, name) => {
        if (MCP_RESPONSE_HEADERS.test(name)) out[name] = value
      })
      if (response.status === 401 || response.status === 403) {
        options.logger.warn("mcp_refused", { status: response.status })
        await response.body?.cancel()
        res.writeHead(response.status, { "content-type": "text/plain" })
        res.end(
          `PCP refused the service's token (${response.status}): check PCP_MCP_TOKEN.`,
        )
        return
      }
      res.writeHead(response.status, out)
      // A stream may say nothing for a while: its headers go out now.
      res.flushHeaders()
      const type = response.headers.get("content-type") ?? ""
      pipeBody(
        response,
        res,
        !lists
          ? undefined
          : type.startsWith("text/event-stream")
            ? sseToolList()
            : type.startsWith("application/json")
              ? jsonToolList()
              : undefined,
      )
    } catch {
      if (res.destroyed) return
      options.logger.warn("mcp_unreachable")
      if (!res.headersSent) res.writeHead(502).end()
      else res.destroy()
    } finally {
      clearTimeout(timer)
    }
  }

  async function forward(req: IncomingMessage, res: ServerResponse) {
    const target = req.url ?? ""
    if (options.mcp && target === MCP_PATH)
      return forwardMcp(options.mcp, req, res)
    if (options.sessionTools && target === SESSION_TOOLS_PATH)
      return sendWebResponse(
        res,
        await options.sessionTools(toWebRequest(req, target)),
      )
    const path = target.split("?")[0]!
    const routed = target.includes("..") ? null : routeOf(path)
    if (
      !routed ||
      !(
        ROUTES.has(`${req.method} ${routed.route}`) ||
        (req.method === "GET" && MODEL_RECORD.test(routed.route))
      )
    ) {
      res.writeHead(404).end()
      return
    }
    const { gateway, route } = routed
    const state = states.get(gateway.name)!
    const length = Number(req.headers["content-length"] ?? 0)
    if (length > MAX_REQUEST_BYTES) {
      res.writeHead(413).end()
      return
    }
    const headers = new Headers()
    for (const name of PASS_REQUEST) {
      const value = req.headers[name]
      if (typeof value === "string") headers.set(name, value)
    }
    headers.set("user-agent", userAgent(req))
    if (gateway.apiKey) headers.set("authorization", `Bearer ${gateway.apiKey}`)
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), UPSTREAM_TIMEOUT_MS)
    timer.unref()
    res.on("close", () => abort.abort())
    const body = req.method === "POST" ? bodyOf(req) : undefined
    try {
      const response = await fetch(`${gateway.baseUrl}${route}`, {
        method: req.method,
        headers,
        body,
        redirect: "error",
        signal: abort.signal,
        duplex: "half",
      } as RequestInit)
      state.lastStatus = response.status
      state.lastAt = Date.now()
      const out: Record<string, string> = {}
      const limits: Record<string, string> = {}
      response.headers.forEach((value, name) => {
        if (!PASS_RESPONSE.test(name)) return
        out[name] = value
        if (name.startsWith("x-ratelimit-")) limits[name] = value
      })
      if (Object.keys(limits).length) {
        state.rateLimit = limits
        state.rateLimitAt = state.lastAt
      }
      if (response.ok) state.refusal = null
      if (response.status >= 400)
        options.logger.warn("gateway_status", {
          gateway: gateway.name,
          status: response.status,
        })
      if (REFUSALS.has(response.status) && route !== "/models") {
        const retry = Number(response.headers.get("retry-after"))
        state.refusal = {
          status: response.status,
          at: state.lastAt,
          retryAfter: Number.isFinite(retry) && retry >= 0 ? retry : null,
        }
        const code = await codeOf(response)
        out["content-type"] = "application/json"
        res.writeHead(response.status, out)
        res.end(
          JSON.stringify({
            error: {
              message: refusalText(gateway.name, response.status),
              type: `gateway_${response.status}`,
              code: code ?? `http_${response.status}`,
            },
          }),
        )
        return
      }
      res.writeHead(response.status, out)
      pipeBody(response, res)
    } catch {
      options.logger.warn("gateway_unreachable", { gateway: gateway.name })
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            error: {
              message: `The gateway ${gateway.name} could not be reached.`,
              type: "gateway",
            },
          }),
        )
      } else res.destroy()
    } finally {
      clearTimeout(timer)
    }
  }

  async function call(
    name: string,
    method: "GET" | "POST",
    route: string,
    options: { body?: unknown; timeoutMs?: number; maxBytes?: number } = {},
  ): Promise<{ status: number; json: unknown; retryAfter?: number | null }> {
    const gateway = gateways.find((g) => g.name === name)
    if (
      !gateway ||
      route.includes("..") ||
      !(
        ROUTES.has(`${method} ${route}`) ||
        (method === "GET" && MODEL_RECORD.test(route))
      )
    )
      throw new Error("not a gateway route")
    const headers = new Headers({
      accept: "application/json",
      "user-agent": USER_AGENT,
    })
    if (options.body !== undefined)
      headers.set("content-type", "application/json")
    if (gateway.apiKey) headers.set("authorization", `Bearer ${gateway.apiKey}`)
    const response = await fetch(`${gateway.baseUrl}${route}`, {
      method,
      headers,
      body:
        options.body === undefined ? undefined : JSON.stringify(options.body),
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
    })
    const state = states.get(name)!
    state.lastStatus = response.status
    state.lastAt = Date.now()
    const max = options.maxBytes ?? 1024 * 1024
    let text = ""
    const reader = response.body?.getReader()
    if (reader)
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        text += Buffer.from(value).toString("utf8")
        if (text.length > max) {
          await reader.cancel()
          throw new Error("answer too long")
        }
      }
    let json: unknown = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    return {
      status: response.status,
      json,
      retryAfter: retryAfterOf(response.headers.get("retry-after")),
    }
  }

  const server: Server = createServer((req, res) => {
    forward(req, res).catch(() => res.destroy())
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })
  const { port } = server.address() as AddressInfo
  const origin = `http://127.0.0.1:${port}`
  return {
    baseUrl: `${origin}/v1`,
    mcpUrl: options.mcp ? `${origin}${MCP_PATH}` : undefined,
    sessionToolsUrl: options.sessionTools
      ? `${origin}${SESSION_TOOLS_PATH}`
      : undefined,
    baseUrlOf: (name) =>
      name === gateways[0]!.name ? `${origin}/v1` : `${origin}/g/${name}/v1`,
    state: states.get(gateways[0]!.name)!,
    states,
    call,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

/** "42s", "42" or "1.5s": seconds, as the rate-limit headers write them. */
function seconds(value: string | undefined): number | null {
  const m = value ? /^(\d+(?:\.\d+)?)s?$/.exec(value.trim()) : null
  return m ? Number(m[1]) : null
}

/**
 * A budget the gateway reported in its last answer's rate-limit headers
 * (ORQ's `X-RateLimit-{Limit,Remaining,Reset}-{Cost,Tokens}`, set when a
 * budget applies to the key): cost first, else tokens; null when none.
 */
export function budgetOf(state: GatewayState): {
  limit: number
  used_percent: number
  resets_at: string | null
  unit: "tokens" | "currency"
} | null {
  for (const [suffix, unit] of [
    ["cost", "currency"],
    ["tokens", "tokens"],
  ] as const) {
    const limit = Number(state.rateLimit[`x-ratelimit-limit-${suffix}`])
    const remaining = Number(state.rateLimit[`x-ratelimit-remaining-${suffix}`])
    if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(remaining))
      continue
    const reset = seconds(state.rateLimit[`x-ratelimit-reset-${suffix}`])
    const used = Math.min(100, Math.max(0, ((limit - remaining) / limit) * 100))
    return {
      limit,
      used_percent: Math.round(used * 10) / 10,
      resets_at:
        reset !== null && state.rateLimitAt !== null
          ? new Date(state.rateLimitAt + reset * 1000).toISOString()
          : null,
      unit,
    }
  }
  return null
}
