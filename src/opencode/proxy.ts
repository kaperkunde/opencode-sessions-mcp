import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http"
type AddressInfo = { port: number }
import { Readable } from "node:stream"

import type { Logger } from "../log.ts"

/**
 * The gateway key never enters opencode. opencode's provider points at
 * this proxy on 127.0.0.1 with a placeholder key; the proxy drops whatever
 * authorization opencode sent, adds `Authorization: Bearer <key>` and
 * passes the request on to the gateway, streaming both ways.
 *
 * Why: everything in opencode's environment and config reaches the
 * agent's shell (its tools run as opencode's user, with its environment),
 * so a key there is a key the model can print. Here it lives only in this
 * process, which runs as another user once started (process.ts).
 *
 * The agent can still send requests through the proxy (it is loopback,
 * and opencode's config names it): it can spend, never read the key. Only
 * the OpenAI-compatible routes opencode uses pass; nothing else does.
 *
 * What it keeps, in memory only: the last status the gateway answered and
 * the rate-limit headers it sent (ORQ's `X-RateLimit-*`), for usage.
 */

const ROUTES = new Set([
  "GET /models",
  "POST /chat/completions",
  "POST /responses",
  "POST /completions",
])
const MAX_REQUEST_BYTES = 32 * 1024 * 1024
const UPSTREAM_TIMEOUT_MS = 15 * 60_000
const PASS_REQUEST = ["content-type", "accept", "accept-encoding"]
const PASS_RESPONSE =
  /^(content-type|content-encoding|retry-after|x-request-id|x-ratelimit-[a-z0-9-]+)$/

export type GatewayState = {
  lastStatus: number | null
  lastAt: number | null
  rateLimit: Record<string, string>
  /** When the rate-limit headers above were heard. */
  rateLimitAt: number | null
}

export type EgressProxy = {
  /** What opencode's provider is told: `http://127.0.0.1:<port>/v1`. */
  baseUrl: string
  state: GatewayState
  close(): Promise<void>
}

export async function startEgressProxy(options: {
  upstream: string
  apiKey: string | undefined
  logger: Logger
}): Promise<EgressProxy> {
  const upstream = options.upstream.replace(/\/+$/, "")
  const state: GatewayState = {
    lastStatus: null,
    lastAt: null,
    rateLimit: {},
    rateLimitAt: null,
  }

  async function forward(req: IncomingMessage, res: ServerResponse) {
    const target = req.url ?? ""
    const path = target.split("?")[0]!
    if (!path.startsWith("/v1/") || target.includes("..")) {
      res.writeHead(404).end()
      return
    }
    const route = path.slice(3)
    if (!ROUTES.has(`${req.method} ${route}`)) {
      res.writeHead(404).end()
      return
    }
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
    if (options.apiKey) headers.set("authorization", `Bearer ${options.apiKey}`)
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), UPSTREAM_TIMEOUT_MS)
    timer.unref()
    res.on("close", () => abort.abort())
    let size = 0
    const body =
      req.method === "POST"
        ? (Readable.toWeb(
            req.on("data", (chunk: Buffer) => {
              size += chunk.length
              if (size > MAX_REQUEST_BYTES) req.destroy()
            }),
          ) as ReadableStream)
        : undefined
    try {
      const response = await fetch(`${upstream}${route}`, {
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
      if (response.status >= 400)
        options.logger.warn("gateway_status", { status: response.status })
      res.writeHead(response.status, out)
      if (!response.body) {
        res.end()
        return
      }
      const stream = Readable.fromWeb(
        response.body as import("node:stream/web").ReadableStream,
      )
      res.on("close", () => stream.destroy())
      stream.on("error", () => res.destroy())
      stream.pipe(res)
    } catch {
      options.logger.warn("gateway_unreachable")
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            error: {
              message: "The gateway could not be reached.",
              type: "gateway",
            },
          }),
        )
      } else res.destroy()
    } finally {
      clearTimeout(timer)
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
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    state,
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
