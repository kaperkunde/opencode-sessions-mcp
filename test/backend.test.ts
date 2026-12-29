import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { callSessionTool, sessionTools } from "@kaperkunde/agent-sessions/mcp"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { opencodeBackend } from "../src/backend.ts"
import { Environments } from "../src/environments.ts"
import { OpencodeClient } from "../src/opencode/client.ts"
import { budgetOf, type GatewayState } from "../src/opencode/proxy.ts"
import { Workspaces } from "../src/workspaces.ts"
import { startFakeOpencode, type FakeOpencode } from "./fake-opencode.ts"

/** What opencode-sessions-mcp adds over the shared contract. */

let fake: FakeOpencode
let gateway: GatewayState
beforeAll(async () => {
  fake = await startFakeOpencode()
})
afterAll(async () => {
  await fake.close()
})
beforeEach(() => {
  fake.sessions.clear()
  fake.sent.length = 0
  gateway = {
    lastStatus: null,
    lastAt: null,
    rateLimit: {},
    rateLimitAt: null,
  }
})

function tools() {
  const client = new OpencodeClient(fake.url, fake.password)
  return sessionTools(
    opencodeBackend({
      client,
      version: "0.1.0",
      opencodeVersion: "2.7.0",
      gateway,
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
      limits: { extra_repos: 0 },
    })
  })
})
