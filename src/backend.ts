import { randomBytes } from "node:crypto"

import type { SessionBackend } from "./vendor/agent-sessions/core/backend.ts"
import {
  MAX_ANSWER_CHARS,
  MAX_ITEM_CHARS,
  MAX_MESSAGE_CHARS,
  clean,
} from "./vendor/agent-sessions/core/rules.ts"
import { redact } from "./vendor/agent-sessions/log.ts"
import {
  BackendFailure,
  Refusal,
  markStarted,
} from "./vendor/agent-sessions/core/errors.ts"
import type {
  Compaction,
  Item,
  ListedSession,
  Message,
  PendingPrompt,
  PromptResponse,
  SessionDetail,
  SessionStatus,
  SideAnswer,
  State,
  StatusQuery,
  Waiting,
} from "./vendor/agent-sessions/core/types.ts"
import type { Environments } from "./environments.ts"
import {
  OpencodeError,
  type OcForm,
  type OcMessage,
  type OcPermission,
  type OcSession,
  type OpencodeClient,
} from "./opencode/client.ts"
import { MODEL_ID } from "./config.ts"
import { PROVIDER_ID } from "./opencode/settings.ts"
import type { Workspaces } from "./workspaces.ts"

/**
 * The SessionBackend over opencode's v2 HTTP API: one opencode server in
 * this container, many sessions, each in a git worktree of its own under
 * the workspace volume. Everything opencode says is untrusted text; what
 * is answered is cut as the shared rules have it (never reasoning, tool
 * inputs or tool results, but for a prompt's input).
 *
 * What maps how (README.md, "Capabilities"):
 * - a message is `POST …/prompt` with `delivery`: priority `next` (and none)
 *   steers (it reaches the agent before its next model call), `later`
 *   queues (after its current work), `now` steers and interrupts with
 *   `resume=true`, so it is taken up at once;
 * - a side question is `POST /api/experimental/session/:id/side`, a /btw
 *   thread forked from the session's context, listed nowhere else and
 *   kept out of its conversation; its id is the request id;
 * - a permission prompt is `…/permission/:id/reply` (`once` or `reject`,
 *   never `always`: standing rules are the owner's, in config), a question
 *   is the `question` tool's form (`…/form/:id/reply`, or cancelled);
 * - archive and rename are `PATCH /api/session/:id`.
 */

export const SESSION_ID = /^ses_[A-Za-z0-9]{8,80}$/

export type BackendOptions = {
  client: OpencodeClient
  workspaces: Workspaces
  environments: Environments
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** How long compact_session waits to see the compaction done. */
  compactWaitMs?: number
  /** How often a wait looks again. */
  pollMs?: number
}

/** Ours, kept on each session we start (opencode keeps it opaque). */
type OurMetadata = {
  repo?: string
  branch?: string
  work_branch?: string
  environment_id?: string
}

const iso = (ms: number | undefined) =>
  ms === undefined ? null : new Date(ms).toISOString()

function ours(session: OcSession): OurMetadata {
  const value = session.metadata?.ocs
  return value && typeof value === "object" ? (value as OurMetadata) : {}
}

function textOf(message: OcMessage): string {
  return (message.content ?? [])
    .filter((p): p is { type: "text"; text: string } => p.type === "text")
    .map((p) => p.text)
    .join("\n")
    .trim()
}

function toolsOf(message: OcMessage): string[] {
  return (message.content ?? [])
    .filter((p) => p.type === "tool")
    .map((p) => String((p as { name: unknown }).name))
}

/** What a turn's end says, in the shared words. */
function outcomeOf(message: OcMessage): string {
  if (message.outcome === "succeeded") return "success"
  if (message.outcome === "interrupted") return "interrupted"
  return message.error?.type ? `error:${message.error.type}` : "error"
}

/** A failure the gateway is behind, said once, never in its own words. */
function gatewayProblem(message: OcMessage | undefined): string | null {
  const error = message?.error
  if (!error?.type?.startsWith("provider.")) return null
  if (
    error.status === 401 ||
    error.status === 403 ||
    error.type === "provider.auth"
  )
    return "The model gateway refused the key (401/403): check the gateway API key on the service's page in PCP."
  if (error.status === 429)
    return "The model gateway answered 429: a rate limit or budget is spent. It goes on when a new message is sent."
  return `The model gateway failed (${error.type}${error.status ? ` ${error.status}` : ""}). It goes on when a new message is sent.`
}

/**
 * The items of a page of messages, newest first, each with a `seq` that
 * goes down strictly (the time it was made, in ms, nudged apart). A turn's
 * end (opencode's `idle` message) is a result item carrying the turn's last
 * reply, which then is not repeated as an assistant item of its own.
 */
export function itemsOf(page: OcMessage[]): {
  items: Item[]
  /** What the session wrote, as the items show it, whole up to the message limit. */
  messages: Message[]
} {
  // The last reply of each turn ended in this page, by message id.
  const replies = new Map<string, string>()
  const folded = new Set<string>()
  for (let i = 0; i < page.length; i++) {
    if (page[i]!.type !== "idle") continue
    for (let j = i + 1; j < page.length; j++) {
      const older = page[j]!
      if (older.type === "idle" || older.type === "user") break
      if (older.type === "assistant" && textOf(older)) {
        replies.set(page[i]!.id, textOf(older))
        folded.add(older.id)
        break
      }
    }
  }
  const items: Item[] = []
  const messages: Message[] = []
  let last = Number.POSITIVE_INFINITY
  for (const m of page) {
    const seq = Math.min(m.time.created, last - 1)
    last = seq
    const at = new Date(m.time.created).toISOString()
    if (m.type === "user" && typeof m.text === "string") {
      items.push({ seq, at, kind: "user", text: clean(m.text, MAX_ITEM_CHARS) })
    } else if (m.type === "assistant") {
      const text = folded.has(m.id) ? "" : textOf(m)
      const tools = toolsOf(m)
      if (!text && tools.length === 0) continue
      items.push({
        seq,
        at,
        kind: "assistant",
        ...(text ? { text: clean(text, MAX_ITEM_CHARS) } : {}),
        ...(tools.length ? { tools } : {}),
      })
      if (text)
        messages.push({ seq, at, text: redact(clean(text, MAX_MESSAGE_CHARS)) })
    } else if (m.type === "idle") {
      const problem =
        m.outcome === "failed"
          ? (gatewayProblem(m) ?? m.error?.message)
          : undefined
      const reply = replies.get(m.id)
      items.push({
        seq,
        at,
        kind: "result",
        outcome: outcomeOf(m),
        ...(problem
          ? { text: clean(problem, MAX_ITEM_CHARS) }
          : reply
            ? { text: clean(reply, MAX_ITEM_CHARS) }
            : {}),
      })
    }
  }
  return { items, messages }
}

/** The question tool's input, as the shared rules read questions. */
function questionInput(
  input: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const raw = input?.questions
  if (!Array.isArray(raw)) return undefined
  return {
    questions: raw.map((q) => {
      const item = (q ?? {}) as Record<string, unknown>
      const { multiple, ...rest } = item
      return { ...rest, multiSelect: multiple === true }
    }),
  }
}

/** Choices joined as the shared rules join them, taken apart again. */
function splitChoices(answer: string): string[] {
  const out: string[] = []
  const re = /\s*("(?:[^"\\]|\\.)*"|[^,]+?)\s*(?:,\s|$)/gy
  let m: RegExpExecArray | null
  while ((m = re.exec(answer)) && m[0] !== "") {
    const part = m[1]!
    out.push(part.startsWith('"') ? (JSON.parse(part) as string) : part)
  }
  return out.length ? out : [answer]
}

export function opencodeBackend(options: BackendOptions): SessionBackend {
  const { client, workspaces, environments } = options
  const now = options.now ?? Date.now
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)))
  const pollMs = options.pollMs ?? 500
  const compactWaitMs = options.compactWaitMs ?? 30_000

  /** opencode's failures, in words a caller can act on. */
  async function call<T>(what: () => Promise<T>): Promise<T> {
    try {
      return await what()
    } catch (error) {
      if (error instanceof OpencodeError) {
        if (error.status === 404)
          throw new Refusal("No such session (or it is gone).")
        if (error.status === 400 || error.status === 409)
          throw new Refusal(
            `opencode refused it: ${error.message.slice(0, 300)}`,
          )
        throw new BackendFailure(
          `opencode failed (${error.status}). Try again; if it goes on, check the service's logs in PCP.`,
        )
      }
      if (error instanceof Refusal || error instanceof BackendFailure)
        throw error
      throw new BackendFailure(
        "opencode did not answer. The service may be starting; try again in a moment.",
      )
    }
  }

  async function pendingPermission(
    id: string,
  ): Promise<OcPermission | undefined> {
    return (await client.permissions(id))[0]
  }

  async function pendingQuestion(
    id: string,
  ): Promise<{ question?: OcForm; other: boolean }> {
    const forms = await client.forms(id)
    const question = forms.find((f) => f.metadata?.kind === "question")
    return {
      question,
      other: forms.some((f) => f.metadata?.kind !== "question"),
    }
  }

  async function waiting(id: string): Promise<Waiting> {
    const permission = await pendingPermission(id)
    if (permission)
      return {
        prompt: {
          requestId: permission.id,
          kind: "permission",
          tool: permission.action,
          description:
            typeof permission.metadata?.description === "string"
              ? permission.metadata.description
              : permission.resources.length
                ? permission.resources.join("\n").slice(0, 500)
                : null,
          handle: permission,
        },
        note: null,
      }
    const { question, other } = await pendingQuestion(id)
    if (question)
      return {
        prompt: {
          requestId: question.id,
          kind: "question",
          tool: "question",
          description: question.title,
          handle: question,
        },
        note: null,
      }
    return {
      note: other
        ? "It waits on a form this server cannot show (not one of its questions)."
        : null,
    }
  }

  async function toolInput(
    id: string,
    source: { messageID: string; id: string } | undefined,
  ): Promise<Record<string, unknown> | undefined> {
    if (!source) return undefined
    const message = await client.message(id, source.messageID)
    for (const part of message.content ?? [])
      if (part.type === "tool" && (part as { id: string }).id === source.id)
        return (part as { state: { input?: Record<string, unknown> } }).state
          .input
    return undefined
  }

  function listed(s: OcSession): ListedSession {
    const meta = ours(s)
    return {
      id: s.id,
      title: s.title ?? "",
      status: s.time.archived ? "archived" : "active",
      updated_at: iso(s.time.updated),
      repo: meta.repo ?? null,
      repos: meta.repo ? [meta.repo] : [],
      launch_id: null,
    }
  }

  async function stateOf(
    session: OcSession,
    wait: Waiting,
    newest: OcMessage | undefined,
  ): Promise<{ state: State; note: string | null }> {
    if (session.time.archived) return { state: "done", note: null }
    if (wait.prompt?.kind === "permission")
      return { state: "needs_permission", note: null }
    if (wait.prompt?.kind === "question")
      return { state: "needs_answer", note: null }
    if ((await client.activeSessions()).has(session.id))
      return { state: "working", note: wait.note }
    const problem = newest?.type === "idle" ? gatewayProblem(newest) : null
    if (problem) return { state: "stalled", note: problem }
    return { state: "waiting", note: wait.note }
  }

  async function sideAnswer(
    mainId: string,
    sideId: string,
    waitMs: number,
  ): Promise<SideAnswer> {
    const started = now()
    for (;;) {
      const [active, page, permission] = await Promise.all([
        client.activeSessions(),
        client.messages(sideId, { limit: 20 }),
        client.permissions(sideId),
      ])
      const newest = page.data[0]
      const done = !active.has(sideId) && newest?.type === "idle"
      const waited = Math.round((now() - started) / 1000)
      if (done) {
        const reply = page.data.find((m) => m.type === "assistant" && textOf(m))
        return {
          answered: Boolean(reply),
          ...(reply
            ? { answer: redact(clean(textOf(reply), MAX_ANSWER_CHARS)) }
            : {}),
          request_id: sideId,
          waited_seconds: waited,
          taken_up: true,
          needs_wake: false,
          note: reply
            ? null
            : (gatewayProblem(newest) ??
              "The side thread ended without an answer."),
        }
      }
      if (permission.length > 0 || now() - started >= waitMs)
        return {
          answered: false,
          request_id: sideId,
          waited_seconds: waited,
          taken_up: true,
          needs_wake: false,
          note:
            permission.length > 0
              ? "The side thread waits on a permission to use a tool, which side questions are not given here: it will not answer. Ask again, as a question it can answer from what it knows."
              : `Not answered yet: call get_answer with request_id ${sideId} (main session ${mainId}).`,
        }
      await sleep(Math.min(pollMs, Math.max(0, waitMs - (now() - started))))
    }
  }

  const backend: SessionBackend = {
    sessionId(value) {
      const id = value.trim()
      if (!SESSION_ID.test(id))
        throw new Refusal(
          "That is not a session id: give the id list_sessions shows (ses_…).",
        )
      return id
    },

    async list(limit) {
      return call(async () => {
        const { data } = await client.listSessions({ limit })
        return { sessions: data.map(listed), note: null }
      })
    },

    async get(id) {
      return call(async () => {
        const [session, wait, active] = await Promise.all([
          client.getSession(id),
          waiting(id),
          client.activeSessions(),
        ])
        const meta = ours(session)
        const detail: SessionDetail = {
          ...listed(session),
          worker_status: session.time.archived
            ? "archived"
            : wait.prompt
              ? "requires_action"
              : active.has(id)
                ? "running"
                : "idle",
          connection_status: null,
          environment_id: meta.environment_id ?? null,
          environment_kind: meta.environment_id ? "opencode_workspace" : null,
          created_at: iso(session.time.created),
          branch: meta.work_branch ?? null,
          model: session.model
            ? `${session.model.providerID}/${session.model.id}`
            : null,
          summary: null,
          summary_as_of: null,
          url: null,
        }
        return { session: detail, waiting: wait }
      })
    },

    async status(id, query: StatusQuery): Promise<SessionStatus> {
      return call(async () => {
        const [session, wait, page] = await Promise.all([
          client.getSession(id),
          waiting(id),
          client.messages(id, { limit: query.events, cursor: query.cursor }),
        ])
        const read = itemsOf(page.data)
        const recent = read.items
        const messages = read.messages.slice(0, query.messages)
        const { state, note } = await stateOf(
          session,
          wait,
          query.cursor ? undefined : page.data[0],
        )
        let compaction: SessionStatus["compaction"]
        if (query.compaction) {
          const done = await client.messages(id, {
            limit: 20,
            type: "compaction",
          })
          const last = done.data.find((m) => m.status === "completed")
          compaction = {
            last: last
              ? ({
                  seq: last.time.created,
                  at: new Date(last.time.created).toISOString(),
                } satisfies Compaction)
              : null,
            note: null,
          }
        }
        return {
          session: listed(session),
          state,
          recent,
          nextCursor: page.cursor.next ?? null,
          messages,
          messagesNote:
            messages.length < query.messages && page.cursor.next
              ? "Older messages are past the events read: read on with cursor."
              : null,
          lastEventAt: page.data[0] ? iso(page.data[0].time.created) : null,
          ...(compaction ? { compaction } : {}),
          waiting: { ...wait, note: wait.note ?? note },
        }
      })
    },

    async send(id, message, priority) {
      await call(async () => {
        if (priority === "later") {
          await client.prompt(id, message, "queue")
          return
        }
        await client.prompt(id, message, "steer")
        if (priority === "now") await client.interrupt(id, true)
      })
    },

    async interrupt(id) {
      return call(() => client.interrupt(id))
    },

    async start(spec) {
      const main = spec.repos[0]!
      if (spec.repos.length > 1)
        throw new Refusal(
          "extra_repos is not supported by this provider yet: start it on one repository.",
        )
      const environment = await environments.get(spec.environmentId)
      const prepared = await call(() =>
        workspaces.prepare({
          repo: main.repo,
          branch: main.branch ?? "main",
          setupScript: environment.setupScript,
          toolchain: environment.toolchain,
        }),
      )
      let session: OcSession
      try {
        session = await client.createSession({
          title: spec.title,
          location: { directory: prepared.directory },
          metadata: {
            ocs: {
              repo: main.repo,
              branch: main.branch ?? "main",
              work_branch: prepared.workBranch,
              environment_id: environment.id,
            } satisfies OurMetadata,
          },
        })
      } catch {
        throw markStarted(
          new BackendFailure(
            "opencode did not make the session; look in list_sessions before starting it again.",
          ),
          null,
        )
      }
      try {
        await client.prompt(session.id, spec.task, "steer")
      } catch {
        throw markStarted(
          new BackendFailure(
            `Session ${session.id} started (its workspace is ready), but the task did not reach it: send it with send_message.`,
          ),
          session.id,
        )
      }
      const notes = [
        spec.connectors
          ? "Connectors are not given to self-hosted sessions yet: it has its own tools only."
          : null,
        prepared.note,
      ].filter(Boolean)
      return {
        sessionId: session.id,
        url: null,
        title: session.title ?? spec.title,
        environmentId: environment.id,
        launchId: null,
        repos: [main.repo],
        connectors: [],
        listed: true,
        note: notes.length ? notes.join(" ") : null,
      }
    },

    async pendingPrompt(id) {
      return call(async () => (await waiting(id)).prompt)
    },

    async promptInput(id, prompt: PendingPrompt) {
      return call(async () => {
        if (prompt.kind === "permission") {
          const permission = prompt.handle as OcPermission
          return toolInput(id, permission.source)
        }
        const form = prompt.handle as OcForm
        return questionInput(await toolInput(id, form.metadata?.tool))
      })
    },

    async respond(id, prompt, response: PromptResponse) {
      await call(async () => {
        if (prompt.kind === "permission") {
          if (response.kind === "deny")
            await client.replyPermission(
              id,
              prompt.requestId,
              "reject",
              response.message,
            )
          else await client.replyPermission(id, prompt.requestId, "once")
          return
        }
        const form = prompt.handle as OcForm
        if (response.kind === "deny") {
          await client.cancelForm(id, form.id, response.message)
          return
        }
        if (response.kind !== "answer")
          throw new Refusal("A question is answered with answer_question.")
        const questions = (questionInput(response.input)?.questions ?? []) as {
          question: string
        }[]
        const answer: Record<string, string | string[]> = {}
        form.fields.forEach((field, index) => {
          const text = questions[index]
            ? response.answers[questions[index].question]
            : undefined
          if (text === undefined) return
          answer[field.key] =
            field.type === "multiselect" ? splitChoices(text) : text
        })
        await client.replyForm(id, form.id, answer)
      })
    },

    async archive(id) {
      return call(async () => {
        const session = await client.getSession(id)
        if (session.time.archived) return false
        await client.updateSession(id, { archived: true })
        return true
      })
    },

    async unarchive(id) {
      await call(() => client.updateSession(id, { archived: false }))
    },

    async rename(id, title) {
      await call(() => client.updateSession(id, { title }))
    },

    sideQuestions: {
      async ask(id, question, waitMs) {
        const side = await call(() => client.side(id, question))
        return call(() => sideAnswer(id, side.id, waitMs))
      },
      async answer(id, requestId, waitMs) {
        if (!SESSION_ID.test(requestId))
          throw new Refusal("That is not a side question's request_id.")
        const main = await call(() => client.sideMain(requestId))
        if (main !== id)
          throw new Refusal(
            "That request_id is not a side question of this session.",
          )
        return call(() => sideAnswer(id, requestId, waitMs))
      },
    },

    compaction: {
      async compact(id, instructions) {
        if (instructions)
          throw new Refusal(
            "opencode's compaction takes no instructions: leave instructions out.",
          )
        return call(async () => {
          const queued = await client.compact(id)
          const started = now()
          while (now() - started < compactWaitMs) {
            const page = await client.messages(id, {
              limit: 5,
              type: "compaction",
            })
            const mine = page.data.find((m) => m.id === queued.data.id)
            if (mine?.status === "completed")
              return { command: "compact", compacted: true }
            if (mine?.status === "failed")
              throw new BackendFailure(
                "The compaction failed: the model's summary did not fit opencode's template. Try again, or with another model.",
              )
            await sleep(pollMs)
          }
          return { command: "compact", compacted: false }
        })
      },
    },

    commands: {
      known: ["/compact", "/model <model id>", "/init", "/review"],
      async run(id, command) {
        const [name, ...rest] = command.slice(1).split(" ")
        const argument = rest.join(" ").trim()
        if (name === "compact") {
          await backend.compaction!.compact(id, argument)
          return { compacted: true }
        }
        if (name === "model") {
          // The session's model from its next call: a gateway model id.
          const model = argument.replace(new RegExp(`^${PROVIDER_ID}/`), "")
          if (!MODEL_ID.test(model))
            throw new Refusal(
              "/model takes a model id, such as /model openai/gpt-5.4-mini.",
            )
          await call(() =>
            client.switchModel(id, { id: model, providerID: PROVIDER_ID }),
          )
          return { compacted: null }
        }
        await call(() => client.command(id, name!, rest.join(" ")))
        return { compacted: null }
      },
    },

    environments: {
      list: (limit) => environments.list(limit),
      create: (spec) => environments.create(spec),
    },
  }
  return backend
}

/** A worktree name of our own: the time and a few random letters. */
export function workName(at: number): string {
  const stamp = new Date(at).toISOString().replace(/[-:T]/g, "").slice(0, 14)
  return `ocs-${stamp}-${randomBytes(3).toString("hex")}`
}
