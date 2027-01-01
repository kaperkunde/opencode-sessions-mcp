/**
 * The one way this server talks to opencode: its v2 HTTP API on loopback,
 * signed in with the password opencode made for itself when it started
 * (src/opencode/process.ts reads it from opencode's own output; it is in
 * no environment variable the agent's shell could read).
 *
 * Only the routes the backend uses are typed here, as opencode 2.7.0's
 * OpenAPI document (`GET /openapi.json`) describes them. A route marked
 * experimental there is named so here, and its use is behind a capability
 * the contract tests pin.
 */

export type OcModelRef = { id: string; providerID: string; variant?: string }

export type OcTokens = {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}

export type OcSession = {
  id: string
  parentID?: string
  fork?: { sessionID: string }
  projectID?: string
  agent?: string
  model?: OcModelRef
  cost?: number
  tokens?: OcTokens
  outcome?: "succeeded" | "failed" | "interrupted"
  time: {
    created: number
    updated: number
    busy?: number
    idle?: number
    archived?: number
  }
  title?: string
  metadata?: Record<string, unknown>
  location?: { directory: string }
  /** Rules of its own, after the config's. */
  permissions?: OcRule[]
}

export type OcRule = {
  action: string
  resource: string
  effect: "allow" | "ask" | "deny"
}

export type OcPart =
  | { type: "text"; text: string }
  | { type: "reasoning"; text?: string }
  | {
      type: "tool"
      id: string
      name: string
      state: {
        status: string
        input?: Record<string, unknown>
        error?: { type?: string; message?: string }
      }
    }
  | { type: string; [key: string]: unknown }

export type OcError = {
  type?: string
  message?: string
  status?: number
}

export type OcMessage = {
  id: string
  type: string
  time: { created: number; completed?: number }
  text?: string
  agent?: string
  model?: OcModelRef
  content?: OcPart[]
  finish?: string
  cost?: number
  tokens?: OcTokens
  outcome?: "succeeded" | "failed" | "interrupted"
  error?: OcError
  status?: string
  reason?: string
  metadata?: Record<string, unknown>
}

export type OcPermission = {
  id: string
  sessionID: string
  action: string
  resources: string[]
  save?: string[]
  metadata?: Record<string, unknown>
  source?: { type: "tool"; messageID: string; id: string }
  message?: string
}

export type OcFormField = {
  key: string
  type?: string
  title?: string
  description?: string
  options?: { value: string; label?: string; description?: string }[]
  custom?: boolean
}

export type OcForm = {
  id: string
  sessionID: string
  title: string
  metadata?: {
    kind?: string
    tool?: { messageID: string; id: string }
    [key: string]: unknown
  }
  fields: OcFormField[]
}

export type OcModel = {
  id: string
  providerID: string
  name: string
  enabled: boolean
  status?: string
  capabilities?: { tools?: boolean; input?: string[] }
  limit?: { context: number; output: number }
  cost?: { input: number; output: number }[]
}

export type OcProject = {
  id: string
  canonical: string
  commands?: { start?: string }
}

export type OcShell = {
  id: string
  status: "running" | "exited" | "timeout" | "killed"
  exit?: number
}

export type Delivery = "steer" | "queue"

/** What opencode answered with a status that is not a success. */
export class OpencodeError extends Error {
  override name = "OpencodeError"
  readonly status: number
  /** opencode's own error tag (`SessionNotFoundError`, …). */
  readonly tag: string | undefined
  constructor(status: number, tag: string | undefined, message: string) {
    super(message)
    this.status = status
    this.tag = tag
  }
}

export type Query = Record<string, string | number | boolean | undefined>

export type ClientOptions = {
  /** Per request; opencode answers most routes at once. */
  timeoutMs?: number
}

/** The longest answer read from opencode, so nothing it says fills memory. */
const MAX_ANSWER_BYTES = 8 * 1024 * 1024

export class OpencodeClient {
  readonly #base: string
  readonly #auth: string
  readonly #timeoutMs: number

  constructor(base: string, password: string, options: ClientOptions = {}) {
    if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(base))
      throw new Error("opencode is reached on 127.0.0.1 only.")
    this.#base = base
    this.#auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
    this.#timeoutMs = options.timeoutMs ?? 15_000
  }

  async request<T>(
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    options: { query?: Query; body?: unknown; timeoutMs?: number } = {},
  ): Promise<T> {
    if (!path.startsWith("/api/")) throw new Error("Not an opencode API path.")
    const url = new URL(path, this.#base)
    for (const [k, v] of Object.entries(options.query ?? {}))
      if (v !== undefined) url.searchParams.set(k, String(v))
    const response = await fetch(url, {
      method,
      headers: {
        authorization: this.#auth,
        accept: "application/json",
        ...(options.body === undefined
          ? {}
          : { "content-type": "application/json" }),
      },
      body:
        options.body === undefined ? undefined : JSON.stringify(options.body),
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? this.#timeoutMs),
    })
    const text = await readCapped(response)
    if (!response.ok) {
      let tag: string | undefined
      let message = `opencode answered ${response.status}`
      try {
        const body = JSON.parse(text) as {
          _tag?: string
          message?: string
          /** Where a WorktreeError has its words (a setup script's failure). */
          data?: { message?: string }
        }
        tag = body._tag
        const said = body.message ?? body.data?.message
        if (typeof said === "string") message = said
      } catch {
        // Not JSON: the status says enough.
      }
      throw new OpencodeError(response.status, tag, message)
    }
    return (text ? JSON.parse(text) : undefined) as T
  }

  // ---- sessions ---------------------------------------------------------

  listSessions(query: {
    limit: number
    archived?: boolean
    cursor?: string
  }): Promise<{
    data: OcSession[]
    cursor: { next?: string | null; previous?: string | null }
  }> {
    return this.request("GET", "/api/session", {
      query: {
        limit: query.limit,
        order: query.cursor ? undefined : "desc",
        parentID: query.cursor ? undefined : "null",
        archived: query.archived === undefined ? undefined : query.archived,
        cursor: query.cursor,
      },
    })
  }

  async getSession(id: string): Promise<OcSession> {
    return (
      await this.request<{ data: OcSession }>(
        "GET",
        `/api/session/${encodeURIComponent(id)}`,
      )
    ).data
  }

  async createSession(body: {
    title: string
    location?: { directory: string }
    model?: OcModelRef
    metadata?: Record<string, unknown>
  }): Promise<OcSession> {
    return (
      await this.request<{ data: OcSession }>("POST", "/api/session", { body })
    ).data
  }

  updateSession(
    id: string,
    body: {
      title?: string
      archived?: boolean
      /** Takes the place of all it had. */
      metadata?: Record<string, unknown>
      /** Rules of its own, after the config's; these take the place of all it had. */
      permissions?: OcRule[]
    },
  ): Promise<void> {
    return this.request("PATCH", `/api/session/${encodeURIComponent(id)}`, {
      body,
    })
  }

  /** For good, with its subagents' sessions and side threads; not its forks. */
  deleteSession(id: string): Promise<void> {
    return this.request("DELETE", `/api/session/${encodeURIComponent(id)}`)
  }

  async activeSessions(): Promise<Set<string>> {
    const { data } = await this.request<{ data: Record<string, unknown> }>(
      "GET",
      "/api/session/active",
    )
    return new Set(Object.keys(data))
  }

  prompt(
    id: string,
    text: string,
    delivery: Delivery,
  ): Promise<{ data: { id: string } }> {
    return this.request(
      "POST",
      `/api/session/${encodeURIComponent(id)}/prompt`,
      {
        body: { text, delivery },
      },
    )
  }

  async interrupt(id: string, resume = false): Promise<boolean> {
    const answer = await this.request<{ interrupted: boolean }>(
      "POST",
      `/api/session/${encodeURIComponent(id)}/interrupt`,
      { query: { resume: resume ? "true" : undefined } },
    )
    return answer.interrupted
  }

  /** Ctrl+B: what the turn waits on goes on in the background; 204. */
  async background(id: string): Promise<void> {
    await this.request(
      "POST",
      `/api/session/${encodeURIComponent(id)}/background`,
      { body: {} },
    )
  }

  compact(id: string): Promise<{ data: { id: string } }> {
    return this.request(
      "POST",
      `/api/session/${encodeURIComponent(id)}/compact`,
      { body: {} },
    )
  }

  command(id: string, name: string, text: string): Promise<void> {
    return this.request(
      "POST",
      `/api/session/${encodeURIComponent(id)}/command`,
      { body: { name, text } },
    )
  }

  switchModel(id: string, model: OcModelRef): Promise<void> {
    return this.request(
      "POST",
      `/api/session/${encodeURIComponent(id)}/model`,
      {
        body: { model },
      },
    )
  }

  messages(
    id: string,
    query: { limit: number; cursor?: string; type?: string },
  ): Promise<{
    data: OcMessage[]
    cursor: { next?: string | null; previous?: string | null }
  }> {
    return this.request(
      "GET",
      `/api/session/${encodeURIComponent(id)}/message`,
      {
        query: {
          limit: query.limit,
          order: query.cursor ? undefined : "desc",
          cursor: query.cursor,
          type: query.type,
        },
      },
    )
  }

  async message(id: string, messageId: string): Promise<OcMessage> {
    const answer = await this.request<{ data: OcMessage } | OcMessage>(
      "GET",
      `/api/session/${encodeURIComponent(id)}/message/${encodeURIComponent(messageId)}`,
    )
    return "data" in answer ? answer.data : answer
  }

  // ---- prompts ----------------------------------------------------------

  async permissions(id: string): Promise<OcPermission[]> {
    return (
      await this.request<{ data: OcPermission[] }>(
        "GET",
        `/api/session/${encodeURIComponent(id)}/permission`,
      )
    ).data
  }

  replyPermission(
    id: string,
    requestId: string,
    decision: "once" | "reject",
    message?: string,
  ): Promise<void> {
    return this.request(
      "POST",
      `/api/session/${encodeURIComponent(id)}/permission/${encodeURIComponent(requestId)}/reply`,
      { body: { decision, ...(message ? { message } : {}) } },
    )
  }

  async forms(id: string): Promise<OcForm[]> {
    return (
      await this.request<{ data: OcForm[] }>(
        "GET",
        `/api/session/${encodeURIComponent(id)}/form`,
      )
    ).data
  }

  replyForm(
    id: string,
    formId: string,
    answer: Record<string, string | string[]>,
  ): Promise<void> {
    return this.request(
      "POST",
      `/api/session/${encodeURIComponent(id)}/form/${encodeURIComponent(formId)}/reply`,
      { body: { answer } },
    )
  }

  cancelForm(id: string, formId: string, message: string): Promise<void> {
    return this.request(
      "DELETE",
      `/api/session/${encodeURIComponent(id)}/form/${encodeURIComponent(formId)}`,
      { query: { message } },
    )
  }

  // ---- side questions (experimental) -------------------------------------

  async side(id: string, question: string): Promise<OcSession> {
    return (
      await this.request<{ data: OcSession }>(
        "POST",
        `/api/experimental/session/${encodeURIComponent(id)}/side`,
        { body: { question } },
      )
    ).data
  }

  async sideMain(sideId: string): Promise<string | null> {
    const { data } = await this.request<{
      data: { mainSessionID: string } | null
    }>(
      "GET",
      `/api/experimental/session/${encodeURIComponent(sideId)}/side/metadata`,
    )
    return data?.mainSessionID ?? null
  }

  /** opencode's own version (`GET /api/info`). */
  async version(): Promise<string | null> {
    const info = await this.request<{ version?: unknown }>("GET", "/api/info")
    return typeof info.version === "string" ? info.version.slice(0, 40) : null
  }

  /** How full a session's context is (experimental). */
  async contextWindow(
    id: string,
  ): Promise<{ measured: number; limit: number } | null> {
    const { data } = await this.request<{
      data: { window?: { measured: number; limit: number } }
    }>(
      "GET",
      `/api/experimental/session/${encodeURIComponent(id)}/context/usage`,
    )
    return data.window ?? null
  }

  // ---- models, usage, projects, shell -------------------------------------

  async models(): Promise<OcModel[]> {
    return (await this.request<{ data: OcModel[] }>("GET", "/api/model")).data
  }

  async defaultModel(): Promise<OcModel | null> {
    return (
      await this.request<{ data: OcModel | null }>("GET", "/api/model/default")
    ).data
  }

  async stats(from?: number): Promise<{
    tokens: OcTokens
    cost: number
    models: { model: OcModelRef; tokens: OcTokens; cost: number }[]
    range: { from: number; to: number }
  }> {
    return (
      await this.request<{
        data: {
          tokens: OcTokens
          cost: number
          models: { model: OcModelRef; tokens: OcTokens; cost: number }[]
          range: { from: number; to: number }
        }
      }>("GET", "/api/experimental/session/stats", {
        query: { from, tools: "none" },
      })
    ).data
  }

  async commands(): Promise<string[]> {
    const { data } = await this.request<{ data: { name: string }[] }>(
      "GET",
      "/api/command",
    )
    return data.map((c) => c.name)
  }

  /** The project opencode keeps for a directory, made on first sight. */
  async projectOf(directory: string): Promise<string> {
    const info = await this.request<{ project: { id: string } }>(
      "GET",
      "/api/location",
      { query: { "location[directory]": directory } },
    )
    return info.project.id
  }

  async projects(): Promise<OcProject[]> {
    return this.request<OcProject[]>("GET", "/api/project")
  }

  updateProject(id: string, body: { commands: { start: string } }) {
    return this.request<OcProject>(
      "PATCH",
      `/api/project/${encodeURIComponent(id)}`,
      { body },
    )
  }

  createWorktree(body: {
    projectID: string
    name: string
    branch?: string
    /** The folder to make it in; opencode's own place without it. */
    directory?: string
  }): Promise<{ directory: string }> {
    return this.request("POST", "/api/worktree", { body, timeoutMs: 600_000 })
  }

  /** Removes a worktree with whatever is in it; its branch stays. */
  deleteWorktree(body: {
    projectID: string
    directory: string
    force: boolean
  }): Promise<void> {
    return this.request("DELETE", "/api/worktree", { body, timeoutMs: 60_000 })
  }

  async runShell(
    command: string,
    cwd: string,
    timeoutMs: number,
  ): Promise<{ exit: number | null; output: string }> {
    const { data } = await this.request<{ data: OcShell }>(
      "POST",
      "/api/shell",
      { body: { command, cwd, timeout: timeoutMs } },
    )
    const deadline = Date.now() + timeoutMs + 5_000
    let shell = data
    while (shell.status === "running" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250))
      shell = (
        await this.request<{ data: OcShell }>(
          "GET",
          `/api/shell/${encodeURIComponent(data.id)}`,
        )
      ).data
    }
    const out = await this.request<{ data: { output: string } }>(
      "GET",
      `/api/shell/${encodeURIComponent(data.id)}/output`,
      { query: { limit: 16384 } },
    )
    return {
      exit: shell.status === "exited" ? (shell.exit ?? null) : null,
      output: out.data.output,
    }
  }
}

async function readCapped(response: Response): Promise<string> {
  if (!response.body) return ""
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_ANSWER_BYTES) {
      await reader.cancel()
      throw new OpencodeError(502, undefined, "opencode's answer is too long.")
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString("utf8")
}
