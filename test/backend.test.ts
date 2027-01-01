import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { callSessionTool, sessionTools } from "@kaperkunde/agent-sessions/mcp"
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { opencodeBackend } from "../src/backend.ts"
import { Environments } from "../src/environments.ts"
import { createLogger } from "../src/log.ts"
import { OpencodeClient } from "../src/opencode/client.ts"
import { budgetOf, type GatewayState } from "../src/opencode/proxy.ts"
import { ModelIds } from "../src/models.ts"
import type { CatalogueModel } from "../src/opencode/catalogue.ts"
import { Workspaces } from "../src/workspaces.ts"
import { startFakeOpencode, type FakeOpencode } from "./fake-opencode.ts"

/** What opencode-sessions-mcp adds over the shared contract. */

let fake: FakeOpencode
let gateway: GatewayState
let states: Map<string, GatewayState>
beforeAll(async () => {
  fake = await startFakeOpencode()
})
afterAll(async () => {
  await fake.close()
})
beforeEach(() => {
  fake.sessions.clear()
  fake.sent.length = 0
  fake.shell.length = 0
  fake.removed.length = 0
  gateway = {
    lastStatus: null,
    lastAt: null,
    rateLimit: {},
    rateLimitAt: null,
  }
  states = new Map([["gateway", gateway]])
  extra = {}
})

let extra: Partial<Parameters<typeof opencodeBackend>[0]> = {}

function tools() {
  const client = new OpencodeClient(fake.url, fake.password)
  return sessionTools(
    opencodeBackend({
      ...extra,
      client,
      version: "0.1.0",
      opencodeVersion: "2.7.0",
      gateway: states,
      workspaces: new Workspaces(client, "/data/workspaces", () => "ocs-t"),
      environments: new Environments(mkdtempSync(join(tmpdir(), "ocs-env-"))),
      sleep: async () => {},
      pollMs: 1,
    }),
  )
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await callSessionTool(tools(), name, args, {
    report: () => {},
  })
  if (result.isError) throw new Error(JSON.stringify(result.content))
  return result.structuredContent as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
}

describe("models", () => {
  it("lists the gateway's models only, with the default marked", async () => {
    const { models, note } = await call("list_models")
    expect(note).toBeNull()
    expect(models).toEqual([
      {
        id: "fake/coder",
        label: "fake/coder",
        context_tokens: 128000,
        tools: true,
        vision: false,
        default: true,
      },
      {
        id: "fake/vision",
        label: "Fake vision",
        context_tokens: null,
        tools: true,
        vision: true,
        default: false,
      },
    ])
  })

  it("switches a session's model before a message sent with one", async () => {
    const s = fake.addSession()
    await call("send_message", {
      session_id: s.info.id,
      message: "hi",
      model: "fake/vision",
    })
    expect(s.info.model).toEqual({ id: "fake/vision", providerID: "gateway" })
    const detail = await call("get_session", { session_id: s.info.id })
    expect(detail.session.model).toBe("fake/vision")
  })
})

describe("session_status", () => {
  it("never says a turn is over without its result, when it ends during the read", async () => {
    const s = fake.addSession()
    s.active = true
    fake.stage(s.info.id, { type: "user", text: "hi" })
    fake.stage(s.info.id, {
      type: "assistant",
      content: [{ type: "text", text: "hello" }],
    })
    const read = OpencodeClient.prototype.messages
    const spy = vi
      .spyOn(OpencodeClient.prototype, "messages")
      .mockImplementationOnce(async function (this: OpencodeClient, ...args) {
        const page = await read.apply(this, args)
        fake.stage(s.info.id, { type: "idle", outcome: "succeeded" })
        s.active = false
        return page
      })
    try {
      const during = await call("session_status", { session_id: s.info.id })
      expect(during.state).toBe("working")
      expect(during.recent[0]).toMatchObject({ kind: "assistant" })
      const after = await call("session_status", { session_id: s.info.id })
      expect(after.state).toBe("waiting")
      expect(after.recent[0]).toMatchObject({
        kind: "result",
        outcome: "success",
        text: "hello",
      })
    } finally {
      spy.mockRestore()
    }
  })
})

describe("token_usage", () => {
  it("counts a session's tokens, with no cost when the gateway has no prices", async () => {
    const s = fake.addSession({
      tokens: {
        input: 120,
        output: 30,
        reasoning: 0,
        cache: { read: 7, write: 0 },
      },
      cost: 0,
    })
    const usage = await call("token_usage", { session_id: s.info.id })
    expect(usage).toMatchObject({
      scope: "session",
      input_tokens: 120,
      output_tokens: 30,
      cached_tokens: 7,
      cost: null,
      budget: null,
      by_model: [{ model: "fake/coder", input_tokens: 120, cost: null }],
    })
  })

  it("adds up every session, in dollars where opencode priced them", async () => {
    fake.addSession({
      tokens: {
        input: 100,
        output: 10,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0.25,
    })
    fake.addSession({
      tokens: {
        input: 50,
        output: 5,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0.5,
    })
    const usage = await call("token_usage")
    expect(usage).toMatchObject({
      scope: "provider",
      input_tokens: 150,
      output_tokens: 15,
      cost: { amount: 0.75, currency: "USD" },
    })
  })

  it("shows a budget the gateway's headers report", async () => {
    gateway.lastAt = gateway.rateLimitAt = Date.UTC(2026, 5, 1)
    gateway.rateLimit = {
      "x-ratelimit-limit-cost": "20",
      "x-ratelimit-remaining-cost": "15",
      "x-ratelimit-reset-cost": "3600s",
    }
    const usage = await call("token_usage")
    expect(usage.budget).toEqual({
      limit: 20,
      used_percent: 25,
      resets_at: "2026-06-01T01:00:00.000Z",
      unit: "currency",
    })
  })
})

describe("budgetOf", () => {
  it("falls back to a token budget and reads no budget from the plan's limit", () => {
    expect(
      budgetOf({
        lastStatus: 200,
        lastAt: 0,
        rateLimitAt: 0,
        rateLimit: {
          "x-ratelimit-limit": "600",
          "x-ratelimit-remaining": "10",
          "x-ratelimit-limit-tokens": "1000",
          "x-ratelimit-remaining-tokens": "900",
          "x-ratelimit-reset-tokens": "42",
        },
      }),
    ).toEqual({
      limit: 1000,
      used_percent: 10,
      resets_at: "1970-01-01T00:00:42.000Z",
      unit: "tokens",
    })
    expect(
      budgetOf({
        lastStatus: 200,
        lastAt: 0,
        rateLimitAt: 0,
        rateLimit: { "x-ratelimit-limit": "600" },
      }),
    ).toBeNull()
  })
})

describe("status", () => {
  it("says how full the context is", async () => {
    const s = fake.addSession()
    fake.stage(s.info.id, { type: "user", text: "hello" })
    const status = await call("session_status", { session_id: s.info.id })
    expect(status.context).toEqual({ used_tokens: 100, limit_tokens: 128000 })
  })
})

describe("provider_info", () => {
  it("names opencode as the harness", async () => {
    const info = await call("provider_info")
    expect(info).toMatchObject({
      provider: "self_hosted",
      version: "0.1.0",
      harness: { name: "opencode", version: "2.7.0" },
      limits: { extra_repos: 10, task_chars: 64_000, message_chars: 64_000 },
    })
  })
})

describe("more gateways", () => {
  const gateways = [
    { name: "orq", baseUrl: "", models: [], discover: false },
    { name: "featherless", baseUrl: "", models: [], discover: false },
  ]
  const kimi: CatalogueModel = {
    id: "featherless/moonshotai/Kimi-K3",
    gateway: "featherless",
    model: "moonshotai/Kimi-K3",
    providerID: "gateway-featherless",
    label: "moonshotai/Kimi-K3",
    context: 262144,
    output: 32768,
    contextFrom: "gateway",
    tools: true,
    vision: false,
    price: { input: 3, output: 15 },
    source: "listed",
    probe: null,
  }
  const fl: GatewayState = {
    lastStatus: null,
    lastAt: null,
    rateLimit: {},
    rateLimitAt: null,
    refusal: null,
  }

  beforeEach(() => {
    fl.refusal = null
    states.set("featherless", fl)
    extra = {
      ids: new ModelIds(gateways),
      catalogue: {
        models: [
          {
            ...kimi,
            id: "fake/coder",
            gateway: "orq",
            model: "fake/coder",
            providerID: "gateway",
            label: "fake/coder",
            context: 32768,
            output: 8192,
            price: null,
          },
          kimi,
        ],
        notes: ["featherless/x: left out."],
      },
    }
  })

  it("lists the catalogue, priced, with what was left out", async () => {
    const { models, note } = await call("list_models")
    expect(models).toEqual([
      expect.objectContaining({
        id: "fake/coder",
        label: "fake/coder (small context: 32k)",
        context_tokens: 32768,
        default: true,
      }),
      {
        id: "featherless/moonshotai/Kimi-K3",
        label: "moonshotai/Kimi-K3 ($3.00 in / $15.00 out per 1M tokens)",
        context_tokens: 262144,
        tools: true,
        vision: false,
        default: false,
      },
    ])
    expect(note).toBe("featherless/x: left out.")
  })

  it("sends on another gateway's model under its provider, and names it back", async () => {
    const s = fake.addSession()
    await call("send_message", {
      session_id: s.info.id,
      message: "hi",
      model: "featherless/moonshotai/Kimi-K3",
    })
    expect(s.info.model).toEqual({
      id: "moonshotai/Kimi-K3",
      providerID: "gateway-featherless",
    })
    const detail = await call("get_session", { session_id: s.info.id })
    expect(detail.session.model).toBe("featherless/moonshotai/Kimi-K3")
  })

  it("says why a working session is held up: its gateway refused just now", async () => {
    const s = fake.addSession({
      model: { id: "moonshotai/Kimi-K3", providerID: "gateway-featherless" },
    })
    s.active = true
    fl.refusal = { status: 429, at: Date.now(), retryAfter: 30 }
    const status = await call("session_status", { session_id: s.info.id })
    expect(status.state).toBe("working")
    expect(status.pending_note).toBe(
      "The gateway featherless answered 429: a rate limit, a concurrency limit or a budget is spent. Try again later, or switch to another model. opencode may be trying again (the gateway asked for 30 s).",
    )
  })

  it("names the gateway when a turn ended on its refusal", async () => {
    const s = fake.addSession({
      model: { id: "moonshotai/Kimi-K3", providerID: "gateway-featherless" },
    })
    fake.stage(s.info.id, {
      type: "idle",
      outcome: "failed",
      error: {
        type: "provider.http",
        status: 402,
        message:
          "The gateway featherless is out of credit (402): add credit there, or switch to another model.",
      },
    } as never)
    const status = await call("session_status", { session_id: s.info.id })
    expect(status.state).toBe("stalled")
    expect(status.pending_note).toBe(
      "The gateway featherless is out of credit (402): add credit there, or switch to another model. It goes on when a new message is sent.",
    )
  })
})

describe("background_work", () => {
  it("asks opencode to move what the turn waits on, and stops nothing", async () => {
    const s = fake.addSession()
    s.active = true
    expect(await call("background_work", { session_id: s.info.id })).toEqual({
      sent: true,
      acknowledged: true,
      moved: null,
    })
    expect(fake.sent).toEqual([
      { sessionId: s.info.id, route: "background", body: {} },
    ])
    expect(s.active).toBe(true)
  })
})

describe("delete_session", () => {
  const folder = "/data/workspaces/sessions/ocs-a"
  const added = {
    repo: "acme/two",
    branch: "main",
    work_branch: "ocs/two",
    environment_id: "default",
    directory: `${folder}/two`,
  }
  const started = {
    location: { directory: "/wt/one" },
    metadata: {
      ocs: { repo: "acme/one", branch: "main", work_branch: "ocs/one" },
    },
  }
  const remove = (s: { info: { id: string } }) =>
    call("delete_session", { session_id: s.info.id })
  const gone = { deleted: true, already: false }

  it("removes its side threads, worktree and branch, and keeps the clone", async () => {
    const s = fake.addSession(started)
    fake.addSession({ location: { directory: "/wt/one-more" } })
    await call("ask_session", { session_id: s.info.id, question: "well?" })
    expect(fake.sessions.size).toBe(3)
    expect(await remove(s)).toEqual(gone)
    expect(fake.sessions.size).toBe(1)
    expect(fake.removed).toEqual(["/wt/one"])
    expect(fake.shell).toHaveLength(1)
    expect(fake.shell[0]).toContain("git branch --quiet -D -- 'ocs/one'")
    expect(await remove(s)).toEqual({ deleted: true, already: true })
  })

  it("removes the folder of one without a repository, and what it added", async () => {
    const s = fake.addSession({
      location: { directory: folder },
      metadata: { ocs: { added: [added] } },
    })
    expect(await remove(s)).toEqual(gone)
    expect(fake.removed).toEqual([added.directory])
    expect(fake.shell.at(-1)).toBe(`rm -rf -- '${folder}'`)
  })

  it("keeps what another session works in, archived or past the first page, until that goes", async () => {
    const fields = {
      location: { directory: folder },
      metadata: { ocs: { added: [added] } },
    }
    const fork = fake.addSession(fields)
    fork.info.time.archived = 1
    for (let i = 0; i < 120; i++) fake.addSession()
    const s = fake.addSession(fields)
    expect(await remove(s)).toEqual(gone)
    expect([...fake.removed, ...fake.shell]).toEqual([])
    expect(await remove(fork)).toEqual(gone)
    expect(fake.removed).toEqual([added.directory])
  })

  it("removes no directory this service did not make", async () => {
    for (const directory of [
      "/data/workspaces/repos/acme/one",
      "/data/workspaces/sessions/..",
      "/data/workspaces/sessions/",
    ])
      expect(
        await remove(fake.addSession({ location: { directory } })),
      ).toEqual(gone)
    expect([...fake.removed, ...fake.shell]).toEqual([])
  })

  it("leaves one that waits on a permission", async () => {
    const s = fake.addSession(started)
    s.permissions.push({
      id: "per_1",
      sessionID: s.info.id,
      action: "shell",
      resources: [],
    })
    expect(await remove(s)).toEqual({ deleted: false, reason: "running" })
    expect(fake.sessions.has(s.info.id)).toBe(true)
    expect(fake.removed).toEqual([])
  })

  it("says deleted, and logs it, when files could not be removed", async () => {
    const lines: string[] = []
    extra = { logger: createLogger((line) => lines.push(line)) }
    const spy = vi
      .spyOn(OpencodeClient.prototype, "deleteWorktree")
      .mockRejectedValueOnce(new Error("no"))
    expect(await remove(fake.addSession(started))).toEqual(gone)
    spy.mockRestore()
    expect(lines.join()).toContain("workspace_left")
  })
})
