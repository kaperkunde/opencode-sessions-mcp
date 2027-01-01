import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http"

import type {
  OcForm,
  OcMessage,
  OcModel,
  OcModelRef,
  OcPermission,
  OcSession,
  OcTokens,
} from "../src/opencode/client.ts"

/** The models the fake's gateway serves (and one of another provider). */
export const MODELS: OcModel[] = [
  {
    id: "fake/coder",
    providerID: "gateway",
    name: "fake/coder",
    enabled: true,
    capabilities: { tools: true, input: ["text"] },
    limit: { context: 128000, output: 8000 },
  },
  {
    id: "fake/vision",
    providerID: "gateway",
    name: "Fake vision",
    enabled: true,
    capabilities: { tools: true, input: ["text", "image"] },
    limit: { context: 0, output: 0 },
  },
  {
    id: "other",
    providerID: "elsewhere",
    name: "Not ours",
    enabled: true,
  },
]

/**
 * A fake of opencode 2.7.0's v2 HTTP API: the routes the backend uses, in
 * the shapes the real one answered when they were checked (README.md,
 * "Capabilities"; the live suite in test/live runs the same flows against
 * the real binary). State is in memory and staged by the test.
 */

export type FakeOpencode = {
  url: string
  password: string
  sessions: Map<string, FakeSession>
  /** Replies to prompts, oldest first. */
  replies: {
    sessionId: string
    requestId: string
    body: Record<string, unknown>
  }[]
  /** Every prompt and command a session was sent. */
  sent: { sessionId: string; route: string; body: Record<string, unknown> }[]
  shell: string[]
  /** Worktrees taken away, by directory. */
  removed: string[]
  addSession(fields?: Partial<OcSession>): FakeSession
  /** Adds a message to a session, as the session would. */
  stage(id: string, fields: Partial<OcMessage> & { type: string }): OcMessage
  close(): Promise<void>
}

export type FakeSession = {
  info: OcSession
  messages: OcMessage[]
  permissions: OcPermission[]
  forms: OcForm[]
  active: boolean
  side?: string
}

export async function startFakeOpencode(
  options: { password?: string } = {},
): Promise<FakeOpencode> {
  const password = options.password ?? "fake-opencode-password-0123456789"
  const sessions = new Map<string, FakeSession>()
  const replies: FakeOpencode["replies"] = []
  const sent: FakeOpencode["sent"] = []
  const shell: string[] = []
  const removed: string[] = []
  let clock = Date.UTC(2026, 0, 1)
  let counter = 0
  const tick = () => (clock += 1000)
  const newId = (prefix: string) =>
    `${prefix}_${(++counter).toString().padStart(4, "0")}fake${Math.random().toString(36).slice(2, 10)}`

  function addSession(fields: Partial<OcSession> = {}): FakeSession {
    const at = tick()
    const session: FakeSession = {
      info: {
        id: newId("ses"),
        title: "New session",
        time: { created: at, updated: at },
        tokens: {
          input: 0,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
        cost: 0,
        model: { id: "fake/coder", providerID: "gateway" },
        ...fields,
      },
      messages: [],
      permissions: [],
      forms: [],
      active: false,
    }
    sessions.set(session.info.id, session)
    return session
  }

  function message(
    s: FakeSession,
    fields: Partial<OcMessage> & { type: string },
  ) {
    const m: OcMessage = {
      id: newId("msg"),
      time: { created: tick() },
      ...fields,
    }
    s.messages.push(m)
    s.info.time.updated = m.time.created
    return m
  }

  function send(res: ServerResponse, status: number, body?: unknown) {
    if (body === undefined) {
      res.writeHead(status).end()
      return
    }
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
    let text = ""
    for await (const chunk of req) text += chunk
    return text ? (JSON.parse(text) as Record<string, unknown>) : {}
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    const expected = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
    if (req.headers.authorization !== expected)
      return send(res, 401, { message: "unauthorized" })
    const url = new URL(req.url ?? "/", "http://fake")
    const parts = url.pathname
      .split("/")
      .filter(Boolean)
      .map(decodeURIComponent)
    const method = req.method ?? "GET"
    const notFound = () =>
      send(res, 404, { _tag: "SessionNotFoundError", message: "not found" })
    const at = (id: string | undefined) => (id ? sessions.get(id) : undefined)

    // /api/session ...
    if (parts[0] === "api" && parts[1] === "session") {
      if (parts.length === 2 && method === "GET") {
        const limit = Number(url.searchParams.get("limit") ?? 50)
        const archived = url.searchParams.get("archived")
        const list = [...sessions.values()]
          .filter((s) => !s.info.parentID && !s.side)
          .filter((s) =>
            archived === null
              ? true
              : (archived === "true") === Boolean(s.info.time.archived),
          )
          .map((s) => s.info)
          .sort((a, b) => b.time.updated - a.time.updated)
        const from = Number(url.searchParams.get("cursor") ?? 0)
        const next = from + limit < list.length ? String(from + limit) : null
        return send(res, 200, {
          data: list.slice(from, from + limit),
          cursor: { next },
        })
      }
      if (parts.length === 2 && method === "POST") {
        const b = await body(req)
        const s = addSession({
          title: String(b.title ?? "New session"),
          ...(b.location
            ? { location: b.location as { directory: string } }
            : {}),
          ...(b.metadata
            ? { metadata: b.metadata as Record<string, unknown> }
            : {}),
          ...(b.model ? { model: b.model as OcSession["model"] } : {}),
        })
        return send(res, 200, { data: s.info })
      }
      if (parts[2] === "active" && parts.length === 3) {
        const data: Record<string, unknown> = {}
        for (const s of sessions.values())
          if (s.active) data[s.info.id] = { type: "running" }
        return send(res, 200, { data })
      }
      const s = at(parts[2])
      if (!s) return notFound()
      const rest = parts.slice(3)
      if (rest.length === 0 && method === "GET")
        return send(res, 200, { data: s.info })
      if (rest.length === 0 && method === "PATCH") {
        const b = await body(req)
        if (typeof b.title === "string") s.info.title = b.title
        if (b.metadata) s.info.metadata = b.metadata as OcSession["metadata"]
        if (b.archived === true) s.info.time.archived = tick()
        if (b.archived === false) delete s.info.time.archived
        return send(res, 204)
      }
      if (rest.length === 0 && method === "DELETE") {
        // Its subagents and side threads go too, a fork does not.
        for (const [id, other] of sessions)
          if (other.info.parentID === s.info.id || other.side === s.info.id)
            sessions.delete(id)
        sessions.delete(s.info.id)
        return send(res, 204)
      }
      if (rest[0] === "prompt" && method === "POST") {
        const b = await body(req)
        sent.push({ sessionId: s.info.id, route: "prompt", body: b })
        message(s, { type: "user", text: String(b.text) })
        return send(res, 200, { data: { id: newId("inb") } })
      }
      if (rest[0] === "interrupt" && method === "POST") {
        const was = s.active
        s.active = false
        sent.push({
          sessionId: s.info.id,
          route: "interrupt",
          body: { resume: url.searchParams.get("resume") },
        })
        return send(res, 200, { interrupted: was })
      }
      if (rest[0] === "background" && method === "POST") {
        sent.push({ sessionId: s.info.id, route: "background", body: {} })
        return send(res, 204)
      }
      if (rest[0] === "compact" && method === "POST") {
        const m = message(s, {
          type: "compaction",
          status: "completed",
          reason: "manual",
        })
        return send(res, 200, { data: { id: m.id } })
      }
      if (rest[0] === "command" && method === "POST") {
        sent.push({
          sessionId: s.info.id,
          route: "command",
          body: await body(req),
        })
        return send(res, 204)
      }
      if (rest[0] === "model" && method === "POST") {
        const b = await body(req)
        s.info.model = b.model as OcSession["model"]
        return send(res, 204)
      }
      if (rest[0] === "message" && rest.length === 1) {
        const limit = Number(url.searchParams.get("limit") ?? 50)
        const type = url.searchParams.get("type")
        const list = [...s.messages]
          .reverse()
          .filter((m) => !type || m.type === type)
          .slice(0, limit)
        return send(res, 200, { data: list, cursor: {} })
      }
      if (rest[0] === "message" && rest.length === 2) {
        const m = s.messages.find((x) => x.id === rest[1])
        return m ? send(res, 200, { data: m }) : notFound()
      }
      if (rest[0] === "permission" && rest.length === 1)
        return send(res, 200, { data: s.permissions })
      if (rest[0] === "permission" && rest[2] === "reply") {
        const i = s.permissions.findIndex((p) => p.id === rest[1])
        if (i < 0) return notFound()
        s.permissions.splice(i, 1)
        replies.push({
          sessionId: s.info.id,
          requestId: rest[1]!,
          body: await body(req),
        })
        return send(res, 204)
      }
      if (rest[0] === "form" && rest.length === 1)
        return send(res, 200, { data: s.forms })
      if (rest[0] === "form" && rest.length >= 2) {
        const i = s.forms.findIndex((f) => f.id === rest[1])
        if (i < 0) return notFound()
        s.forms.splice(i, 1)
        replies.push({
          sessionId: s.info.id,
          requestId: rest[1]!,
          body:
            method === "DELETE"
              ? { cancel: url.searchParams.get("message") }
              : await body(req),
        })
        return send(res, 204)
      }
    }

    if (
      parts[0] === "api" &&
      parts[1] === "experimental" &&
      parts[2] === "session"
    ) {
      if (parts[3] === "stats" && method === "GET") {
        const from = Number(url.searchParams.get("from") ?? 0)
        const total = {
          input: 0,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        }
        const byModel = new Map<
          string,
          { model: OcModelRef; tokens: OcTokens; cost: number }
        >()
        let cost = 0
        for (const x of sessions.values()) {
          if (x.info.time.created < from || !x.info.tokens) continue
          const t = x.info.tokens
          total.input += t.input
          total.output += t.output
          total.cache.read += t.cache.read
          cost += x.info.cost ?? 0
          const key = `${x.info.model?.providerID}/${x.info.model?.id}`
          const row = byModel.get(key) ?? {
            model: x.info.model!,
            tokens: {
              input: 0,
              output: 0,
              reasoning: 0,
              cache: { read: 0, write: 0 },
            },
            cost: 0,
          }
          row.tokens.input += t.input
          row.tokens.output += t.output
          row.cost += x.info.cost ?? 0
          byModel.set(key, row)
        }
        return send(res, 200, {
          data: {
            range: { from: from || Date.UTC(2026, 0, 1), to: clock },
            tokens: total,
            cost,
            models: [...byModel.values()],
          },
        })
      }
      const s = at(parts[3])
      if (!s) return notFound()
      if (parts[4] === "side" && method === "POST") {
        const b = await body(req)
        const side = addSession({ title: String(b.question) })
        side.side = s.info.id
        message(side, { type: "user", text: String(b.question) })
        message(side, {
          type: "assistant",
          content: [{ type: "text", text: `side: ${String(b.question)}` }],
        })
        message(side, { type: "idle", outcome: "succeeded" })
        return send(res, 200, { data: side.info })
      }
      if (parts[4] === "side" && parts[5] === "metadata")
        return send(res, 200, {
          data: s.side ? { mainSessionID: s.side } : null,
        })
      if (parts[4] === "context" && parts[5] === "usage")
        return send(res, 200, {
          data: {
            sessionID: s.info.id,
            window: {
              measured: s.messages.length * 100,
              limit: 128000,
              lastOutput: 0,
              lastReasoning: 0,
            },
          },
        })
    }

    if (url.pathname === "/api/model/default")
      return send(res, 200, {
        data: {
          id: "fake/coder",
          providerID: "gateway",
          name: "fake/coder",
          enabled: true,
        },
      })
    if (url.pathname === "/api/model") return send(res, 200, { data: MODELS })
    if (url.pathname === "/api/info")
      return send(res, 200, {
        version: "2.7.0",
        pid: 1,
        urls: [],
        paths: { tmp: "/tmp" },
      })
    if (url.pathname === "/api/command")
      return send(res, 200, { data: [{ name: "init" }, { name: "review" }] })
    if (url.pathname === "/api/location") {
      const dir = url.searchParams.get("location[directory]") ?? "/"
      return send(res, 200, {
        directory: dir,
        project: {
          id: `prj_${Buffer.from(dir).toString("hex").slice(0, 12)}`,
          directory: dir,
          canonical: dir,
        },
      })
    }
    if (parts[0] === "api" && parts[1] === "project" && method === "PATCH") {
      const b = await body(req)
      return send(res, 200, {
        id: parts[2],
        canonical: "/",
        commands: b.commands,
      })
    }
    if (url.pathname === "/api/worktree" && method === "POST") {
      const b = await body(req)
      return send(res, 200, {
        directory: `/data/workspaces/wt/${String(b.name)}`,
        name: b.name,
      })
    }
    if (url.pathname === "/api/worktree" && method === "DELETE") {
      removed.push(String((await body(req)).directory))
      return send(res, 204)
    }
    if (url.pathname === "/api/shell" && method === "POST") {
      const b = await body(req)
      shell.push(String(b.command))
      return send(res, 200, {
        data: {
          id: newId("sh"),
          status: "exited",
          exit: 0,
          command: b.command,
        },
      })
    }
    if (parts[0] === "api" && parts[1] === "shell" && parts[3] === "output")
      return send(res, 200, {
        data: { output: "", cursor: 0, size: 0, truncated: false },
      })
    if (parts[0] === "api" && parts[1] === "shell")
      return send(res, 200, {
        data: { id: parts[2], status: "exited", exit: 0 },
      })
    return send(res, 404, { message: "no route" })
  }

  const server = createServer((req, res) => {
    route(req, res).catch(() => send(res, 500, { message: "fake failed" }))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as { port: number }).port
  return {
    url: `http://127.0.0.1:${port}`,
    password,
    sessions,
    replies,
    sent,
    shell,
    removed,
    addSession,
    stage: (id, fields) => message(sessions.get(id)!, fields),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}
