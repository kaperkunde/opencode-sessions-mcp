import { randomBytes } from "node:crypto"

import {
  BackendFailure,
  MAX_ANSWER_CHARS,
  MAX_ITEM_CHARS,
  MAX_MESSAGE_CHARS,
  MODEL_ID,
  Refusal,
  clean,
  markStarted,
  redact,
  type Compaction,
  type ContextUse,
  type Item,
  type ListedSession,
  type Message,
  type ModelList,
  type Money,
  type PendingPrompt,
  type PromptResponse,
  type ProviderIdentity,
  type Session,
  type SessionBackend,
  type SessionDetail,
  type SessionStatus,
  type SessionUsage,
  type SideAnswer,
  type State,
  type StatusQuery,
  type TokenUsage,
  type Waiting,
} from "@kaperkunde/agent-sessions"

import type { Environments } from "./environments.ts"
import { call } from "./opencode/call.ts"
import type { Logger } from "./log.ts"
import {
  OpencodeError,
  type OcForm,
  type OcMessage,
  type OcPermission,
  type OcModelRef,
  type OcSession,
  type OpencodeClient,
} from "./opencode/client.ts"
import { ModelIds } from "./models.ts"
import {
  SMALL_CONTEXT,
  type Catalogue,
  type CatalogueModel,
} from "./opencode/catalogue.ts"
import { budgetOf, refusalText, type GatewayState } from "./opencode/proxy.ts"
import {
  ours,
  Repositories,
  reposOf,
  type OurMetadata,
} from "./repositories.ts"
import type { Workspaces } from "./workspaces.ts"

/**
 * The SessionBackend over opencode's v2 HTTP API: one opencode server in
 * this container, many sessions, each in a git worktree of its own under
 * the workspace volume (or a folder, when it starts without a repository;
 * repositories.ts). Everything opencode says is untrusted text; what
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
 * - archive and rename are `PATCH /api/session/:id`;
 * - delete is `DELETE /api/session/:id`, which takes its side threads along,
 *   and then what this service made for it: its worktrees, their branches
 *   and its folder (repositories.ts, cleanUp).
 */

export const SESSION_ID = /^ses_[A-Za-z0-9]{8,80}$/

export type BackendOptions = {
  client: OpencodeClient
  /** This server's version and opencode's, for provider_info. */
  version: string
  opencodeVersion: string | null
  /** What the egress proxy last heard from the gateway (a budget's headers). */
  gateway?: Map<string, GatewayState>
  /** How callers' model ids map to opencode's (one gateway by default). */
  ids?: ModelIds
  /** The models sessions may use, as they are now; opencode's own list without it. */
  catalogue?: Pick<Catalogue, "models" | "notes">
  workspaces: Workspaces
  environments: Environments
  /** The one the sessions' own tools use too; made here without it. */
  repositories?: Repositories
  logger?: Logger
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** How long compact_session waits to see the compaction done. */
  compactWaitMs?: number
  /** How often a wait looks again. */
  pollMs?: number
}

const iso = (ms: number | undefined) =>
  ms === undefined ? null : new Date(ms).toISOString()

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

/** The gateway the egress proxy named in a refusal it wrote (proxy.ts refusalText). */
const PROXY_WORDS =
  /The gateway ([a-z][a-z0-9-]{0,30}) (?:refused its key|is out of credit|answered 429|failed|could not be reached)/

/**
 * A failure the gateway is behind, said once in this server's words,
 * never the gateway's: named after the gateway when the proxy said which.
 */
function gatewayProblem(message: OcMessage | undefined): string | null {
  const error = message?.error
  if (!error?.type?.startsWith("provider.")) return null
  if (error.type === "provider.no-route")
    return "The session's model is not in this service's list (any more). The conversation is kept: choose another model from list_models, with send_message's model or run_command /model."
  const named = PROXY_WORDS.exec(error.message ?? "")?.[1]
  const status =
    error.status ?? (error.type === "provider.auth" ? 401 : undefined)
  const again = " It goes on when a new message is sent."
  if (status && [401, 402, 403, 429].includes(status))
    return named
      ? refusalText(named, status) +
          (status === 401 || status === 403 ? "" : again)
      : status === 402
        ? "The model gateway is out of credit (402): add credit there, or switch to another model." +
          again
        : status === 429
          ? "The model gateway answered 429: a rate limit or budget is spent." +
            again
          : "The model gateway refused the key (401/403): check the gateway API key on the service's page in PCP."
  if (named && /could not be reached/.test(error.message ?? ""))
    return `The gateway ${named} could not be reached.${again}`
  return `The model gateway failed (${error.type}${status ? ` ${status}` : ""}).${again}`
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

/** Money opencode counted, or null: it counts 0 when it has no prices. */
function usd(cost: number | undefined): Money | null {
  return cost !== undefined && cost > 0
    ? { amount: cost, currency: "USD" }
    : null
}

function usageOf(session: OcSession): SessionUsage {
  return {
    input_tokens: session.tokens?.input ?? null,
    output_tokens: session.tokens?.output ?? null,
    cost: usd(session.cost),
  }
}

/** A model's name for people, with its price per million tokens. */
function priceLabel(m: CatalogueModel): string {
  const label =
    m.contextFrom && m.context < SMALL_CONTEXT
      ? `${m.label} (small context: ${Math.round(m.context / 1024)}k)`
      : m.label
  if (!m.price) return label
  const usd = (n: number) => `$${n.toFixed(2)}`
  return `${label} (${usd(m.price.input)} in / ${usd(m.price.output)} out per 1M tokens)`
}

/** The tools opencode gives a session (its permission actions), for provider_info. */
export const HARNESS_TOOLS = [
  "shell",
  "read",
  "edit",
  "glob",
  "grep",
  "question",
  "webfetch",
  "websearch",
  "subagent",
  "skill",
  "todo",
]

export function opencodeBackend(options: BackendOptions): SessionBackend {
  const { client, workspaces, environments } = options
  const repositories =
    options.repositories ?? new Repositories(client, workspaces, environments)
  const now = options.now ?? Date.now
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)))
  const pollMs = options.pollMs ?? 500
  const compactWaitMs = options.compactWaitMs ?? 30_000
  const ids =
    options.ids ??
    new ModelIds([
      { name: "gateway", baseUrl: "", models: [], discover: false },
    ])
  const modelName = (ref: OcModelRef | undefined) =>
    ref ? (ids.fromRef(ref) ?? `${ref.providerID}/${ref.id}`) : null

  /** A refusal the proxy heard lately from the gateway behind a session. */
  function recentRefusal(session: OcSession): string | null {
    const gateway = ids.gatewayOf(session.model?.providerID)
    const refusal = gateway
      ? options.gateway?.get(gateway.name)?.refusal
      : undefined
    if (!gateway || !refusal || now() - refusal.at > 120_000) return null
    return `${refusalText(gateway.name, refusal.status)} opencode may be trying again${refusal.retryAfter !== null ? ` (the gateway asked for ${refusal.retryAfter} s)` : ""}.`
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

  /** How full its context is (an experimental route: null when it fails). */
  async function contextOf(id: string): Promise<ContextUse | null> {
    try {
      const window = await client.contextWindow(id)
      return window
        ? { used_tokens: window.measured, limit_tokens: window.limit || null }
        : null
    } catch {
      return null
    }
  }

  function sessionOf(s: OcSession): Session {
    const repos = reposOf(ours(s))
    return {
      id: s.id,
      title: s.title ?? "",
      status: s.time.archived ? "archived" : "active",
      updated_at: iso(s.time.updated),
      repo: repos[0] ?? null,
      repos,
    }
  }

  function listed(s: OcSession): ListedSession {
    return { ...sessionOf(s), launch_id: null }
  }

  function stateOf(
    session: OcSession,
    wait: Waiting,
    newest: OcMessage | undefined,
    active: boolean,
  ): { state: State; note: string | null } {
    if (session.time.archived) return { state: "done", note: null }
    if (wait.prompt?.kind === "permission")
      return { state: "needs_permission", note: null }
    if (wait.prompt?.kind === "question")
      return { state: "needs_answer", note: null }
    if (active)
      return { state: "working", note: wait.note ?? recentRefusal(session) }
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

  const provider: ProviderIdentity = {
    kind: "self_hosted",
    name: "Self-hosted (opencode)",
    version: options.version,
    harness: {
      name: "opencode",
      version: options.opencodeVersion,
      tools: HARNESS_TOOLS,
      mcp_servers: [],
    },
  }

  const backend: SessionBackend = {
    provider,
    notes: NOTES,
    optionalRepo: true,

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
          ...sessionOf(session),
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
          branch: meta.work_branch ?? meta.added?.[0]?.work_branch ?? null,
          model: modelName(session.model),
          summary: null,
          summary_as_of: null,
          url: null,
          native_id: null,
          limited: null,
          usage: usageOf(session),
        }
        return { session: detail, waiting: wait }
      })
    },

    async status(id, query: StatusQuery): Promise<SessionStatus> {
      return call(async () => {
        // Asked before the messages are read: opencode writes a turn's end
        // before the session stops being active, so a session not active
        // here has its last result in the page. The other way round, a turn
        // that ends in between reads as over, with no result.
        const active = (await client.activeSessions()).has(id)
        const [session, wait, page, context] = await Promise.all([
          client.getSession(id),
          waiting(id),
          client.messages(id, { limit: query.events, cursor: query.cursor }),
          contextOf(id),
        ])
        const read = itemsOf(page.data)
        const recent = read.items
        const messages = read.messages.slice(0, query.messages)
        const { state, note } = stateOf(
          session,
          wait,
          query.cursor ? undefined : page.data[0],
          active,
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
          session: sessionOf(session),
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
          context,
          usage: usageOf(session),
        }
      })
    },

    async send(id, message, options = {}) {
      const { priority, model } = options
      await call(async () => {
        if (model !== undefined) await client.switchModel(id, ids.toRef(model))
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

    background: {
      async move(id) {
        await call(() => client.background(id))
        // opencode answers nothing: whether anything ran it does not say.
        return { acknowledged: true, moved: null }
      },
    },

    async start(spec) {
      const [main, ...extra] = spec.repos
      const environment = await environments.get(spec.environmentId)
      const branch = main?.branch ?? "main"
      const workspace = main
        ? await call(() =>
            workspaces.prepare({
              repo: main.repo,
              branch,
              setupScript: environment.setupScript,
              toolchain: environment.toolchain,
            }),
          )
        : null
      // Without a repository, an empty folder: the session adds its own.
      const directory =
        workspace?.directory ?? (await call(() => workspaces.emptyFolder()))
      let session: OcSession
      try {
        session = await client.createSession({
          title: spec.title,
          location: { directory },
          ...(spec.model ? { model: ids.toRef(spec.model) } : {}),
          metadata: {
            ocs: {
              ...(main && workspace
                ? {
                    repo: main.repo,
                    branch,
                    work_branch: workspace.workBranch,
                  }
                : {}),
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
      // One that cannot be added does not stop the start: it is in the note.
      const repos = main ? [main.repo] : []
      const extraNotes: string[] = []
      for (const { repo, branch } of extra)
        try {
          const { note } = await repositories.add(session.id, { repo, branch })
          repos.push(repo)
          if (note) extraNotes.push(`${repo}: ${note}`)
        } catch (error) {
          extraNotes.push(
            `${repo} was not added: ${error instanceof Error ? error.message : "it failed"}`,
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
        !main && environment.setupScript
          ? "Its environment's setup script runs when it adds a repository."
          : null,
        workspace?.note,
        ...extraNotes,
      ].filter(Boolean)
      return {
        sessionId: session.id,
        url: null,
        title: session.title ?? spec.title,
        environmentId: environment.id,
        launchId: null,
        repos,
        connectors: [],
        listed: true,
        note: notes.length ? notes.join(" ") : null,
      }
    },

    prompts: {
      async pending(id) {
        return call(async () => (await waiting(id)).prompt)
      },

      async input(id, prompt: PendingPrompt) {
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
          const questions = (questionInput(response.input)?.questions ??
            []) as {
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
    },

    priority: true,

    archive: {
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
    },

    deletion: {
      async delete(id) {
        return repositories.alone(id, () =>
          call(async () => {
            let session: OcSession
            try {
              session = await client.getSession(id)
              const [active, wait] = await Promise.all([
                client.activeSessions(),
                waiting(id),
              ])
              if (active.has(id) || wait.prompt)
                return { deleted: false, reason: "running" }
              await client.deleteSession(id)
            } catch (error) {
              if (
                error instanceof OpencodeError &&
                error.tag === "SessionNotFoundError"
              )
                return { deleted: true, already: true }
              throw error
            }
            // The session is gone whatever comes of its files.
            const left = await repositories.cleanUp(session).catch(() => null)
            if (left === null || left.length > 0)
              options.logger?.warn("workspace_left", {
                session: id,
                directories: left?.join(" ") ?? "unknown",
              })
            return { deleted: true, already: false }
          }),
        )
      },
    },

    titles: {
      async set(id, title) {
        await call(() => client.updateSession(id, { title }))
      },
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
      instructions: false,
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
          const model = argument
          if (!MODEL_ID.test(model))
            throw new Refusal(
              "/model takes a model id as list_models shows it, such as /model openai/gpt-5.4-mini.",
            )
          await call(() => client.switchModel(id, ids.toRef(model)))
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

    usage: {
      async tokens(query): Promise<TokenUsage> {
        return call(async () => {
          const budgetFor = (providerID: string | undefined) => {
            const gateway = ids.gatewayOf(providerID)
            const state = gateway
              ? options.gateway?.get(gateway.name)
              : undefined
            return state ? budgetOf(state) : null
          }
          if (query.sessionId) {
            const id = backend.sessionId(query.sessionId)
            const session = await client.getSession(id)
            const budget = budgetFor(session.model?.providerID)
            return {
              scope: "session",
              period_start: iso(session.time.created),
              input_tokens: session.tokens?.input ?? null,
              output_tokens: session.tokens?.output ?? null,
              cached_tokens: session.tokens?.cache.read ?? null,
              cost: usd(session.cost),
              budget,
              by_model: session.model
                ? [
                    {
                      model: modelName(session.model)!,
                      input_tokens: session.tokens?.input ?? null,
                      output_tokens: session.tokens?.output ?? null,
                      cost: usd(session.cost),
                    },
                  ]
                : [],
            }
          }
          const since = query.since ? Date.parse(query.since) : undefined
          if (since !== undefined && Number.isNaN(since))
            throw new Refusal("since is an ISO 8601 time.")
          const stats = await client.stats(since)
          // The main gateway's: the one sessions use unless told otherwise.
          const budget = budgetFor(ids.toRef("main").providerID)
          return {
            scope: "provider",
            period_start: iso(stats.range.from),
            input_tokens: stats.tokens.input,
            output_tokens: stats.tokens.output,
            cached_tokens: stats.tokens.cache.read,
            cost: usd(stats.cost),
            budget,
            by_model: stats.models.map((m) => ({
              model: modelName(m.model)!,
              input_tokens: m.tokens.input,
              output_tokens: m.tokens.output,
              cost: usd(m.cost),
            })),
          }
        })
      },
    },

    models: {
      async list(): Promise<ModelList> {
        const catalogue = options.catalogue
        if (catalogue) {
          const fallback = ids.fromRef(
            (await call(() => client.defaultModel())) ?? undefined,
          )
          return {
            models: catalogue.models.map((m) => ({
              id: m.id,
              label: priceLabel(m),
              context_tokens: m.contextFrom ? m.context : null,
              tools: m.tools,
              vision: m.vision,
              default: m.id === fallback,
            })),
            note: catalogue.notes.length
              ? catalogue.notes.join(" ").slice(0, 4000)
              : null,
          }
        }
        return call(async () => {
          const [models, fallback] = await Promise.all([
            client.models(),
            client.defaultModel(),
          ])
          const ours = models.filter(
            (m) => ids.fromRef(m) !== null && m.enabled,
          )
          return {
            models: ours.map((m) => ({
              id: ids.fromRef(m)!,
              label: m.name || m.id,
              context_tokens: m.limit?.context || null,
              tools: m.capabilities?.tools ?? null,
              vision: m.capabilities?.input
                ? m.capabilities.input.includes("image")
                : null,
              default:
                fallback?.providerID === m.providerID && fallback.id === m.id,
            })),
            note: ours.length
              ? null
              : "The gateway lists no models yet: check GATEWAY_BASE_URL and DEFAULT_MODEL on the service's page.",
          }
        })
      },
    },
  }
  return backend
}

/** Where opencode differs, said in the tools' own descriptions. */
export const NOTES: SessionBackend["notes"] = {
  start_session:
    "Self-hosted: the repository is cloned into the service's workspace volume and the session works in a git worktree of its own, on a branch ocs/<name>; an environment's setup script runs there first. Started without a repository, it works in an empty folder and adds the repositories it turns out to need itself: no need to ask which. It has no connectors.",
  send_message:
    "priority next steers: the message reaches the agent before its next model call; later queues it after the current work.",
  delete_session:
    "Its side threads, git worktrees, ocs/ branches and folder go too, with every change in them that was not pushed; what a fork of it still works in stays.",
  compact_session: "opencode's compaction takes no instructions.",
  ask_session:
    "The side thread forks the session's context; it may read files but never writes to the main conversation.",
  answer_permission:
    "An allow runs the tool once; standing rules are the service's PERMISSION_MODE.",
  token_usage:
    "Tokens are counted by opencode, over the sessions it still has: a deleted one no longer counts; cost in USD where the model's price is known (from its gateway, or the service's PRICES), budget from the gateway's rate-limit headers.",
}

/** A worktree name of our own: the time and a few random letters. */
export function workName(at: number): string {
  const stamp = new Date(at).toISOString().replace(/[-:T]/g, "").slice(0, 14)
  return `ocs-${stamp}-${randomBytes(3).toString("hex")}`
}
