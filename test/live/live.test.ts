import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { opencodeBackend } from "../../src/backend.ts"
import { Environments } from "../../src/environments.ts"
import { OpencodeClient } from "../../src/opencode/client.ts"
import {
  layout,
  prepare,
  startOpencode,
  waitReady,
  type Started,
} from "../../src/opencode/process.ts"
import { startEgressProxy, type EgressProxy } from "../../src/opencode/proxy.ts"
import { opencodeSettings } from "../../src/opencode/settings.ts"
import { buildCatalogue } from "../../src/opencode/catalogue.ts"
import type { Gateway } from "../../src/config.ts"
import { ModelIds, providerOf } from "../../src/models.ts"
import type { SessionBackend } from "@kaperkunde/agent-sessions"
import { callSessionTool, sessionTools } from "@kaperkunde/agent-sessions/mcp"

import { createLogger } from "../../src/log.ts"
import { Workspaces } from "../../src/workspaces.ts"
import { startFakeGateway, type FakeGateway } from "../fake-openai.ts"

/**
 * The service's parts against the real opencode (the pinned binary,
 * scripts/fetch-opencode.sh) and the fake gateway: every tool's flow as a
 * client calls it. Skipped, saying so, when the binary is not there.
 */

const BIN =
  process.env.OPENCODE_BIN ??
  resolve(import.meta.dirname, "../../.opencode/bin/opencode")
const HAVE = existsSync(BIN)
if (!HAVE)
  console.warn(
    `live tests skipped: no opencode at ${BIN} (scripts/fetch-opencode.sh)`,
  )

const KEY = "fake-gateway-key-for-tests"
const SECOND_KEY = "second-gateway-key-for-tests"
const logger = createLogger(process.env.OCS_LIVE_LOG ? undefined : () => {})

let gateway: FakeGateway
let second: FakeGateway
let proxy: EgressProxy
let opencode: Started
let client: OpencodeClient
let backend: SessionBackend
let repo: string

async function call(tool: string, args: Record<string, unknown> = {}) {
  const faults: unknown[] = []
  const result = await callSessionTool(sessionTools(backend), tool, args, {
    report: (event) => faults.push(event),
  })
  if (result.isError)
    throw new Error(
      `${tool}: ${JSON.stringify(result.content)} ${JSON.stringify(faults)}`,
    )
  return result.structuredContent as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
}

async function until<T>(
  what: () => Promise<T | undefined | false>,
  ms = 20_000,
): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = await what()
    if (value) return value
    if (Date.now() - started > ms) throw new Error("timed out")
    await new Promise((r) => setTimeout(r, 200))
  }
}

const settled = (id: string) =>
  until(async () => {
    const s = await call("session_status", { session_id: id })
    return s.state !== "working" && s
  })

async function newSession(title: string): Promise<string> {
  const s = await client.createSession({ title, location: { directory: repo } })
  return s.id
}

describe.skipIf(!HAVE)("against opencode itself", () => {
  beforeAll(async () => {
    gateway = await startFakeGateway({ key: KEY })
    // Like Featherless: model records with tool use and prices.
    second = await startFakeGateway({
      key: SECOND_KEY,
      records: [
        {
          id: "moonshotai/Kimi-K3",
          context_length: 262144,
          features: { tool_use: true },
          price: { input: 3, output: 15 },
        },
        { id: "moonshotai/Kimi-K3.1-Pro", features: { image_input: true } },
      ],
    })
    const gateways: Gateway[] = [
      {
        name: "gateway",
        baseUrl: gateway.url,
        apiKey: KEY,
        models: ["fake/coder", "fake/small"],
        discover: true,
      },
      {
        name: "featherless",
        baseUrl: second.url,
        apiKey: SECOND_KEY,
        models: ["moonshotai/Kimi-K3", "moonshotai/Kimi-K3.1-Pro"],
        discover: false,
      },
    ]
    proxy = await startEgressProxy({ gateways, logger })
    const ids = new ModelIds(gateways)
    const catalogue = await buildCatalogue({
      gateways,
      defaultModel: "fake/coder",
      prices: {},
      probe: false,
      proxy,
      logger,
    })
    const dir = mkdtempSync(join(tmpdir(), "ocs-live-"))
    const dirs = layout(dir)
    const env = await prepare({
      layout: dirs,
      settings: opencodeSettings({
        providers: gateways.map((g, i) => ({
          providerID: providerOf(g, i),
          name: g.name,
          baseUrl: proxy.baseUrlOf(g.name),
        })),
        defaultModel: ids.toRef("fake/coder"),
        models: catalogue.models,
        permissionMode: "edits",
      }),
      env: { ...process.env, NODE_ENV: "test" },
      logger,
    })
    repo = join(dirs.workspaces, "repo")
    mkdirSync(repo, { recursive: true })
    writeFileSync(join(repo, "README.md"), "hello\n")
    for (const args of [
      ["init", "-q", "-b", "main"],
      ["-c", "user.email=t@example.com", "-c", "user.name=t", "add", "."],
      [
        "-c",
        "user.email=t@example.com",
        "-c",
        "user.name=t",
        "commit",
        "-qm",
        "one",
      ],
    ])
      execFileSync("git", args, { cwd: repo })
    opencode = await startOpencode({
      bin: BIN,
      cwd: dirs.workspaces,
      env,
      logger,
    })
    client = new OpencodeClient(opencode.url, opencode.password)
    await waitReady(
      async () => (await client.defaultModel()) !== null,
      logger,
      30_000,
    )
    backend = opencodeBackend({
      client,
      workspaces: new Workspaces(
        client,
        dirs.workspaces,
        () => `ocs-live-${Date.now()}`,
      ),
      environments: new Environments(dirs.state),
      pollMs: 200,
      version: "0.1.0",
      opencodeVersion: await client.version(),
      gateway: proxy.states,
      ids,
      catalogue,
    })
  }, 90_000)

  afterAll(async () => {
    opencode?.child.kill("SIGTERM")
    await proxy?.close()
    await gateway?.close()
    await second?.close()
  })

  it("sends a message and reads the turn's result; the key goes only through the proxy", async () => {
    const id = await newSession("live one")
    expect(
      await call("send_message", { session_id: id, message: "hello there" }),
    ).toEqual({
      sent: true,
      interrupted: null,
    })
    const status = await settled(id)
    expect(status.state).toBe("waiting")
    expect(status.recent[0]).toMatchObject({
      kind: "result",
      outcome: "success",
      text: "echo: hello there",
    })
    const sent = gateway.completions()
    expect(sent.length).toBeGreaterThan(0)
    expect(sent.every((r) => r.authorization === `Bearer ${KEY}`)).toBe(true)
  })

  it("hands the longest message on whole", async () => {
    const id = await newSession("live long")
    const { limits } = await call("provider_info")
    // Three bytes a character: the most the limit lets through.
    const message = `${"€".repeat(limits.message_chars - 4)} end`
    await call("send_message", { session_id: id, message })
    expect((await settled(id)).recent[0]).toMatchObject({ outcome: "success" })
    expect(
      gateway
        .completions()
        .some((r) => JSON.stringify(r.body).includes(message)),
    ).toBe(true)
  })

  it("asks a permission, runs the tool once allowed, and the shell sees no secret", async () => {
    const id = await newSession("live permission")
    await call("send_message", {
      session_id: id,
      message: '[[tool:shell {"command":"env","description":"show env"}]]',
    })
    const waiting = await until(async () => {
      const s = await call("session_status", { session_id: id })
      return s.state === "needs_permission" && s
    })
    expect(waiting.pending_permission.tool).toBe("shell")
    await call("answer_permission", {
      session_id: id,
      request_id: waiting.pending_permission.request_id,
      decision: "allow",
      expected_input: waiting.pending_permission.input,
    })
    const done = await settled(id)
    expect(done.recent[0].text).toMatch(/^done: /)
    // What the shell printed went back to the model: none of our secrets.
    const all = JSON.stringify(gateway.completions().map((r) => r.body))
    expect(all).toContain("OPENCODE")
    expect(all).not.toContain(KEY)
    expect(all).not.toContain(opencode.password)
  })

  it("passes a denial on to the model", async () => {
    const id = await newSession("live deny")
    await call("send_message", {
      session_id: id,
      message: '[[tool:shell {"command":"ls","description":"list"}]]',
    })
    const waiting = await until(async () => {
      const s = await call("session_status", { session_id: id })
      return s.state === "needs_permission" && s
    })
    await call("answer_permission", {
      session_id: id,
      request_id: waiting.pending_permission.request_id,
      decision: "deny",
      message: "Not now.",
    })
    await settled(id)
    expect(JSON.stringify(gateway.completions().at(-1)!.body)).toContain(
      "Not now.",
    )
  })

  it("answers the question tool", async () => {
    const id = await newSession("live question")
    const question = {
      questions: [
        {
          question: "Which side?",
          header: "Side",
          options: [
            { label: "Left", description: "the left" },
            { label: "Right", description: "the right" },
          ],
        },
      ],
    }
    await call("send_message", {
      session_id: id,
      message: `[[tool:question ${JSON.stringify(question)}]]`,
    })
    const waiting = await until(async () => {
      const s = await call("session_status", { session_id: id })
      return s.state === "needs_answer" && s
    })
    expect(waiting.pending_question.questions[0]).toMatchObject({
      question: "Which side?",
      options: [{ label: "Left" }, { label: "Right" }],
    })
    await call("answer_question", {
      session_id: id,
      request_id: waiting.pending_question.request_id,
      answers: [{ question: "Which side?", choices: ["Left"] }],
    })
    await settled(id)
    expect(JSON.stringify(gateway.completions().at(-1)!.body)).toContain("Left")
  })

  it("answers a side question without touching the conversation", async () => {
    const id = await newSession("live side")
    await call("send_message", { session_id: id, message: "first" })
    await settled(id)
    const answer = await call("ask_session", {
      session_id: id,
      question: "what now?",
      timeout_seconds: 20,
    })
    expect(answer).toMatchObject({ answered: true })
    expect(answer.answer).toMatch(/what now\?/)
    const status = await call("session_status", { session_id: id })
    expect(JSON.stringify(status.recent)).not.toContain("what now?")
    const listed = await call("list_sessions", { limit: 50 })
    expect(listed.sessions.map((s: { id: string }) => s.id)).not.toContain(
      answer.request_id,
    )
  })

  it("steers with priority now, which interrupts a slow turn", async () => {
    const id = await newSession("live steer")
    await call("send_message", { session_id: id, message: "[[slow:4000]]" })
    await until(
      async () =>
        (await call("session_status", { session_id: id })).state === "working",
    )
    await call("send_message", {
      session_id: id,
      message: "URGENT",
      priority: "now",
    })
    const status = await until(async () => {
      const s = await call("session_status", { session_id: id })
      return s.state === "waiting" && s.recent[0].text === "echo: URGENT" && s
    })
    expect(
      status.recent.some(
        (i: { outcome?: string }) => i.outcome === "interrupted",
      ),
    ).toBe(true)
  })

  it("compacts, renames, archives, and switches the model", async () => {
    const id = await newSession("live manage")
    await call("send_message", {
      session_id: id,
      message: "something to summarise",
    })
    await settled(id)
    expect(await call("compact_session", { session_id: id })).toMatchObject({
      sent: true,
      compacted: true,
    })
    expect(
      (await call("session_status", { session_id: id })).last_compaction,
    ).not.toBeNull()
    await call("rename_session", { session_id: id, title: "Renamed" })
    expect((await call("get_session", { session_id: id })).session.title).toBe(
      "Renamed",
    )
    expect(
      await call("run_command", {
        session_id: id,
        command: "/model fake/small",
      }),
    ).toMatchObject({ sent: true })
    await call("send_message", { session_id: id, message: "on the small one" })
    await settled(id)
    expect(gateway.completions().at(-1)!.body.model).toBe("fake/small")
    await call("archive_session", { session_id: id })
    const listed = await call("list_sessions", { limit: 50 })
    expect(listed.sessions.map((s: { id: string }) => s.id)).not.toContain(id)
  })

  it("lists the gateway's models, sends on a model by name, and counts tokens", async () => {
    const models = await call("list_models")
    const ids = models.models.map((m: { id: string }) => m.id)
    expect(ids).toEqual(expect.arrayContaining(["fake/coder", "fake/small"]))
    expect(
      models.models.find((m: { id: string }) => m.id === "fake/coder").default,
    ).toBe(true)
    const id = await newSession("live models")
    await call("send_message", {
      session_id: id,
      message: "count me",
      model: "fake/small",
    })
    await settled(id)
    expect(gateway.completions().at(-1)!.body.model).toBe("fake/small")
    const session = await call("token_usage", { session_id: id })
    expect(session.scope).toBe("session")
    expect(session.input_tokens).toBeGreaterThan(0)
    expect(session.output_tokens).toBeGreaterThan(0)
    const all = await call("token_usage")
    expect(all.scope).toBe("provider")
    expect(all.input_tokens).toBeGreaterThanOrEqual(session.input_tokens)
    const info = await call("provider_info")
    expect(info.provider).toBe("self_hosted")
    expect(info.harness.version).toMatch(/^2\./)
    const status = await call("session_status", { session_id: id })
    expect(status.context === null || status.context.used_tokens >= 0).toBe(
      true,
    )
  })

  it("runs a second gateway's model by its prefix, with that gateway's key, priced", async () => {
    const models = await call("list_models")
    const kimi = models.models.find(
      (m: { id: string }) => m.id === "featherless/moonshotai/Kimi-K3",
    )
    expect(kimi).toMatchObject({
      label: "moonshotai/Kimi-K3 ($3.00 in / $15.00 out per 1M tokens)",
      context_tokens: 262144,
      tools: true,
      default: false,
    })
    // Not marked for tools there, and not tried: left out, and said so.
    expect(models.models.map((m: { id: string }) => m.id)).not.toContain(
      "featherless/moonshotai/Kimi-K3.1-Pro",
    )
    expect(models.note).toContain("moonshotai/Kimi-K3.1-Pro")

    const id = await newSession("live second gateway")
    const before = gateway.completions().length
    await call("send_message", {
      session_id: id,
      message: "over there",
      model: "featherless/moonshotai/Kimi-K3",
    })
    const status = await settled(id)
    expect(status.recent[0]).toMatchObject({ text: "echo: over there" })
    const sent = second.completions()
    expect(sent.at(-1)!.body.model).toBe("moonshotai/Kimi-K3")
    expect(sent.every((r) => r.authorization === `Bearer ${SECOND_KEY}`)).toBe(
      true,
    )
    expect(gateway.completions().length).toBe(before)
    const { session } = await call("get_session", { session_id: id })
    expect(session.model).toBe("featherless/moonshotai/Kimi-K3")
    const usage = await call("token_usage", { session_id: id })
    expect(usage.cost?.currency).toBe("USD")
    expect(usage.cost?.amount).toBeGreaterThan(0)
  })

  it("says plainly that a gateway is out of credit, naming it", async () => {
    const id = await newSession("live no credit")
    await call("send_message", {
      session_id: id,
      message: "[[status:402]]",
      model: "featherless/moonshotai/Kimi-K3",
    })
    const status = await settled(id)
    expect(status.state).toBe("stalled")
    expect(status.pending_note).toMatch(
      /^The gateway featherless is out of credit/,
    )
    expect(JSON.stringify(status)).not.toContain("own words")
  }, 120_000)

  it.skipIf(process.env.OCS_LIVE_CLONE === "0")(
    "starts a session: clones the repository, makes its worktree and branch, and sends the task",
    async () => {
      const started = await call("start_session", {
        repo: "octocat/Hello-World",
        branch: "master",
        task: "look around",
      })
      expect(started.repos).toEqual(["octocat/Hello-World"])
      const id = started.session_id as string
      const status = await settled(id)
      expect(status.recent[0]).toMatchObject({
        kind: "result",
        text: "echo: look around",
      })
      const { session } = await call("get_session", { session_id: id })
      expect(session.branch).toMatch(/^ocs\/ocs-live-/)
      expect(session.repo).toBe("octocat/Hello-World")
    },
    120_000,
  )
})
