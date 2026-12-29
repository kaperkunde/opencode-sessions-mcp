/**
 * A fake OpenAI-compatible gateway (/v1/models, /v1/chat/completions,
 * streamed or not), for tests and the prototype. Nothing here reaches a
 * real model. What it answers is scripted by markers in the newest user
 * text:
 *
 *   [[tool:<name> <json arguments>]]  one tool call, then text once the
 *                                     tool's result comes back
 *   [[slow:<ms>]]                     text streamed slowly over <ms>
 *   anything else                     "echo: <the text>"
 *
 * Every request is kept in `requests` (headers and body) so a test can
 * check what opencode sent: the key, the model, the tools.
 */
import { createServer, type IncomingMessage, type Server } from "node:http"
import type { AddressInfo } from "node:net"

export interface FakeRequest {
  path: string
  authorization: string | undefined
  body: Record<string, unknown>
}

export interface FakeGateway {
  url: string
  requests: FakeRequest[]
  /** Completion calls only (not /v1/models). */
  completions(): FakeRequest[]
  close(): Promise<void>
}

export interface FakeOptions {
  models?: string[]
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
  const models = options.models ?? ["fake/coder", "fake/small"]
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
    requests.push({ path, authorization: req.headers.authorization, body })
    if (options.key && req.headers.authorization !== `Bearer ${options.key}`) {
      res.writeHead(401, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: "bad key", type: "auth" } }))
      return
    }
    if (req.method === "GET" && path.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          object: "list",
          data: models.map((id) => ({ id, object: "model", owned_by: "fake" })),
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
    const p = plan((body.messages as Message[] | undefined) ?? [])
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
