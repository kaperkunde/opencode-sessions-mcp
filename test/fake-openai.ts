/**
 * A fake OpenAI-compatible gateway (/v1/models, /v1/chat/completions,
 * streamed or not), for tests and the prototype. Nothing here reaches a
 * real model. What it answers is scripted by markers in the newest user
 * text:
 *
 *   [[tool:<name> <json arguments>]]  one tool call, then text once the
 *                                     tool's result comes back
 *   [[slow:<ms>]]                     text streamed slowly over <ms>
 *   "Call the <name> tool…"           that tool, with no arguments (as
 *                                     the catalogue's probe asks)
 *   [[status:<code>]]                 the gateway refuses with <code>
 *                                     (402 out of credit, 429 a limit),
 *                                     its own words in the body
 *   anything else                     "echo: <the text>"
 *
 * With `records`, it is a gateway like Featherless: /v1/models lists each
 * model with its context, features and pricing, and /v1/models/<id> answers
 * one model's record (404 for an unknown one). Without, like ORQ: the list
 * is ids only, and there is no record.
 *
 * Every request is kept in `requests` (headers and body) so a test can
 * check what opencode sent: the key, the model, the tools.
 */
import { createServer, type IncomingMessage, type Server } from "node:http"
import type { AddressInfo } from "node:net"

export interface FakeRequest {
  path: string
  authorization: string | undefined
  userAgent?: string | undefined
  body: Record<string, unknown>
}

export interface FakeGateway {
  url: string
  requests: FakeRequest[]
  /** Completion calls only (not /v1/models). */
  completions(): FakeRequest[]
  close(): Promise<void>
}

/** A model's record, as Featherless serves it. */
export interface FakeRecord {
  id: string
  context_length?: number
  max_completion_tokens?: number
  features?: { tool_use?: boolean; image_input?: boolean }
  /** USD per million tokens. */
  price?: { input: number; output: number }
}

export interface FakeOptions {
  models?: string[]
  records?: FakeRecord[]
  /** Models that never call a tool: they answer in text. */
  noTools?: string[]
  /** Every completion answers this status (402: out of credit). */
  status?: number
  /** Models whose completions answer 404, as for one it does not have. */
  unknown?: string[]
  /** A model's completions answer 429 this many times first. */
  busy?: Record<string, number>
  /** When set, a request without `Bearer <key>` gets a 401. */
  key?: string
  port?: number
}

type Message = { role: string; content?: unknown; tool_calls?: unknown }

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content
  if (Array.isArray(content))
    return content
      .map((p) =>
        p && typeof p === "object" && "text" in p ? String(p.text) : "",
      )
      .join("")
  return ""
}

const readBody = async (req: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(c as Buffer)
  return Buffer.concat(chunks).toString("utf8")
}

const SUMMARY = [
  "## Objective",
  "- Test the session.",
  "## Requirements",
  "- (none)",
  "## Decisions",
  "- (none)",
  "## Work State",
  "### Completed",
  "- (none)",
  "### Active",
  "- (none)",
  "### Blocked",
  "- (none)",
  "## Next Move",
  "1. (none)",
  "## Relevant Files",
  "(none)",
  "## Important Context",
  "- (none)",
].join("\n")

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface Plan {
  status?: number
  text?: string
  tool?: { name: string; arguments: string }
  slowMs?: number
}

const plan = (messages: Message[]): Plan => {
  const last = messages.at(-1)
  if (last?.role === "tool")
    return { text: `done: ${textOf(last.content).slice(0, 60)}` }
  const user = [...messages].reverse().find((m) => m.role === "user")
  const text = textOf(user?.content).trim()
  if (
    /<template>[\s\S]*## Objective/.test(text) ||
    /summary template/.test(text)
  )
    return { text: SUMMARY }
  const status = /\[\[status:(\d{3})\]\]/.exec(text)
  if (status) return { status: Number(status[1]) }
  const ping = /^Call the ([\w.-]+) tool/.exec(text)
  if (ping) return { tool: { name: ping[1]!, arguments: "{}" } }
  const tool = /\[\[tool:([\w.-]+) (\{.*?\})\]\]/s.exec(text)
  if (tool) return { tool: { name: tool[1]!, arguments: tool[2]! } }
  const slow = /\[\[slow:(\d+)\]\]/.exec(text)
  if (slow)
    return { text: "slow reply, part by part.", slowMs: Number(slow[1]) }
  return { text: `echo: ${text.slice(-200)}` }
}

export const startFakeGateway = async (
  options: FakeOptions = {},
): Promise<FakeGateway> => {
  const models = options.records
    ? options.records.map((r) => r.id)
    : (options.models ?? ["fake/coder", "fake/small"])
  const recordOf = (r: FakeRecord) => ({
    id: r.id,
    object: "model",
    owned_by: "fake",
    context_length: r.context_length ?? 32768,
    ...(r.max_completion_tokens
      ? { max_completion_tokens: r.max_completion_tokens }
      : {}),
    features: r.features ?? {},
    ...(r.price
      ? {
          pricing: {
            prompt: r.price.input / 1e6,
            completion: r.price.output / 1e6,
            input: r.price.input,
            output: r.price.output,
          },
        }
      : {}),
  })
  const requests: FakeRequest[] = []
  let n = 0
  const server: Server = createServer(async (req, res) => {
    const raw = await readBody(req)
    const path = (req.url ?? "/").split("?")[0]!
    let body: Record<string, unknown> = {}
    try {
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
    } catch {
      body = {}
    }
    if (path === "/_requests") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify(requests))
      return
    }
    requests.push({
      path,
      authorization: req.headers.authorization,
      userAgent: req.headers["user-agent"],
      body,
    })
    if (options.key && req.headers.authorization !== `Bearer ${options.key}`) {
      res.writeHead(401, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: "bad key", type: "auth" } }))
      return
    }
    const one = /\/models\/(.+)$/.exec(path)
    // As Featherless does: Node's own user agent gets 404 "Gone.".
    if (
      options.records &&
      req.method === "GET" &&
      /^(node|undici)\b/i.test(req.headers["user-agent"] ?? "")
    ) {
      res.writeHead(404, { "content-type": "text/plain" })
      res.end("Gone.")
      return
    }
    if (req.method === "GET" && one) {
      const record = options.records?.find(
        (r) => r.id === decodeURIComponent(one[1]!),
      )
      res.writeHead(record ? 200 : 404, { "content-type": "application/json" })
      res.end(
        JSON.stringify(
          record ? recordOf(record) : { error: { message: "not found" } },
        ),
      )
      return
    }
    if (req.method === "GET" && path.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          object: "list",
          data: options.records
            ? options.records.map(recordOf)
            : models.map((id) => ({ id, object: "model", owned_by: "fake" })),
        }),
      )
      return
    }
    if (req.method !== "POST" || !path.endsWith("/chat/completions")) {
      res.writeHead(404)
      res.end()
      return
    }
    const id = `chatcmpl-${++n}`
    const model = String(body.model ?? models[0])
    if (options.unknown?.includes(model)) {
      res.writeHead(404, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: "no such model" } }))
      return
    }
    const left = options.busy?.[model] ?? 0
    if (left > 0) options.busy![model] = left - 1
    const p: Plan = options.status
      ? { status: options.status }
      : left > 0
        ? { status: 429 }
        : options.noTools?.includes(String(body.model))
          ? { text: "I cannot call tools." }
          : plan((body.messages as Message[] | undefined) ?? [])
    if (p.status) {
      res.writeHead(p.status, {
        "content-type": "application/json",
        ...(p.status === 429 ? { "retry-after": left > 0 ? "2" : "30" } : {}),
      })
      res.end(
        JSON.stringify({
          error: {
            message: "<b>the gateway's own words, never shown</b>",
            type: p.status === 402 ? "insufficient_quota" : "rate_limit",
            code: p.status === 402 ? "insufficient_quota" : null,
          },
        }),
      )
      return
    }
    const usage = {
      prompt_tokens: 100 + n,
      completion_tokens: 10,
      total_tokens: 110 + n,
      prompt_tokens_details: { cached_tokens: 0 },
    }
    const created = Math.floor(Date.now() / 1000)
    if (!body.stream) {
      const message = p.tool
        ? {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: `call_${n}`, type: "function", function: p.tool },
            ],
          }
        : { role: "assistant", content: p.text }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          id,
          object: "chat.completion",
          created,
          model,
          choices: [
            {
              index: 0,
              message,
              finish_reason: p.tool ? "tool_calls" : "stop",
            },
          ],
          usage,
        }),
      )
      return
    }
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    })
    const send = (delta: unknown, finish: string | null = null, extra = {}) =>
      res.write(
        `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`,
      )
    let closed = false
    res.on("close", () => (closed = true))
    send({ role: "assistant", content: "" })
    if (p.tool) {
      send({
        tool_calls: [
          {
            index: 0,
            id: `call_${n}`,
            type: "function",
            function: { name: p.tool.name, arguments: "" },
          },
        ],
      })
      send({
        tool_calls: [{ index: 0, function: { arguments: p.tool.arguments } }],
      })
      send({}, "tool_calls")
    } else {
      const words = (p.text ?? "").split(/(?<= )/)
      for (const w of words) {
        if (closed) return
        if (p.slowMs) await sleep(p.slowMs / words.length)
        send({ content: w })
      }
      send({}, "stop")
    }
    if (closed) return
    res.write(
      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [], usage })}\n\n`,
    )
    res.write("data: [DONE]\n\n")
    res.end()
  })
  await new Promise<void>((r) =>
    server.listen(options.port ?? 0, "127.0.0.1", r),
  )
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    completions: () =>
      requests.filter((r) => r.path.endsWith("/chat/completions")),
    close: () =>
      new Promise((r) => {
        server.closeAllConnections()
        server.close(() => r())
      }),
  }
}

// Run on its own (node test/fake-openai.ts [port]) for the prototype.
if (import.meta.url === `file://${process.argv[1]}`) {
  const g = await startFakeGateway({
    port: Number(process.argv[2] ?? 0),
    key: process.env.FAKE_KEY,
  })
  console.log(g.url)
}
