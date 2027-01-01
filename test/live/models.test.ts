import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { callSessionTool, sessionTools } from "@kaperkunde/agent-sessions/mcp"

import { opencodeBackend } from "../../src/backend.ts"
import type { Gateway } from "../../src/config.ts"
import { Environments } from "../../src/environments.ts"
import { createMcpHttpServer } from "../../src/http.ts"
import { createLogger } from "../../src/log.ts"
import { ModelChanges } from "../../src/model-changes.ts"
import { modelTools } from "../../src/model-tools.ts"
import { ModelIds, providerOf } from "../../src/models.ts"
import {
  buildCatalogue,
  type CatalogueModel,
} from "../../src/opencode/catalogue.ts"
import { OpencodeClient } from "../../src/opencode/client.ts"
import {
  layout,
  prepare,
  startOpencode,
  waitReady,
  writeSettings,
} from "../../src/opencode/process.ts"
import { startEgressProxy } from "../../src/opencode/proxy.ts"
import { opencodeSettings } from "../../src/opencode/settings.ts"
import { Workspaces } from "../../src/workspaces.ts"
import { startFakeGateway } from "../fake-openai.ts"

/**
 * The models changed while the service runs, against the real opencode and
 * fake gateways: put together as src/main.ts does it, and started again on the
 * same data folder for a restart.
 */

const BIN =
  process.env.OPENCODE_BIN ??
  resolve(import.meta.dirname, "../../.opencode/bin/opencode")
const logger = createLogger(process.env.OCS_LIVE_LOG ? undefined : () => {})

const closers: (() => Promise<unknown> | void)[] = []
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
})

async function fakes() {
  const main = await startFakeGateway({
    key: "k1",
    models: ["fake/coder", "fake/small", "fake/mute", "fake/loading"],
    noTools: ["fake/mute"],
    unknown: ["fake/none"],
    busy: { "fake/loading": 1, "fake/hidden": 1 },
  })
  const second = await startFakeGateway({
    key: "k2",
    records: [
      {
        id: "moonshotai/Kimi-K3",
        context_length: 262144,
        features: { tool_use: true },
        price: { input: 3, output: 15 },
      },
      // Not marked for tools, though it calls one when tried.
      { id: "moonshotai/Kimi-K3.1-Pro", context_length: 65536, features: {} },
    ],
  })
  closers.push(main.close, second.close)
  return { main, second }
}

async function start(
  gateway: Awaited<ReturnType<typeof fakes>>,
  dataDir: string,
  variables: { models?: string[]; onlyMain?: boolean } = {},
) {
  const gateways: Gateway[] = [
    {
      name: "orq",
      baseUrl: gateway.main.url,
      apiKey: "k1",
      models: variables.models ?? ["fake/small"],
      discover: false,
    },
    {
      name: "featherless",
      baseUrl: gateway.second.url,
      apiKey: "k2",
      models: [],
      discover: false,
    },
  ].slice(0, variables.onlyMain ? 1 : 2)
  const proxy = await startEgressProxy({ gateways, logger })
  const ids = new ModelIds(gateways)
  const input = { defaultModel: "fake/coder", prices: {}, limits: {} }
  const catalogue = await buildCatalogue({
    ...input,
    gateways,
    probe: false,
    proxy,
    logger,
  })
  const dirs = layout(dataDir)
  const changes = new ModelChanges({
    ...input,
    gateways,
    catalogue,
    proxy,
    stateDir: dirs.state,
    logger,
  })
  const settings = (models: CatalogueModel[], defaultModel: string) =>
    opencodeSettings({
      providers: gateways.map((g, i) => ({
        providerID: providerOf(g, i),
        name: g.name,
        baseUrl: proxy.baseUrlOf(g.name),
      })),
      defaultModel: ids.toRef(defaultModel),
      models,
      permissionMode: "edits",
    })
  const env = await prepare({
    layout: dirs,
    settings: settings(changes.configured, changes.defaultModel),
    env: { ...process.env, NODE_ENV: "test" },
    logger,
  })
  const opencode = await startOpencode({
    bin: BIN,
    cwd: dirs.workspaces,
    env,
    logger,
  })
  const client = new OpencodeClient(opencode.url, opencode.password)
  await waitReady(async () => (await client.defaultModel()) !== null, logger)
  changes.connect({
    client,
    write: async (models, defaultModel) => {
      await writeSettings({
        layout: dirs,
        settings: settings(models, defaultModel),
      })
    },
  })
  const backend = opencodeBackend({
    client,
    workspaces: new Workspaces(client, dirs.workspaces, () => "ocs-models"),
    environments: new Environments(dirs.state),
    pollMs: 100,
    version: "0.1.0",
    opencodeVersion: null,
    gateway: proxy.states,
    ids,
    catalogue: changes,
  })
  const tools = [...sessionTools(backend), ...modelTools(changes)]
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    const ended = new Promise((r) => opencode.child.once("exit", r))
    opencode.child.kill("SIGKILL")
    await ended
    await proxy.close()
  }
  closers.push(stop)

  const raw = (tool: string, args: Record<string, unknown> = {}) =>
    callSessionTool(tools, tool, args)
  const textOf = (r: Awaited<ReturnType<typeof raw>>) =>
    r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n")
  const service = {
    client,
    backend,
    changes,
    dirs,
    stop,
    async call(tool: string, args: Record<string, unknown> = {}) {
      const result = await raw(tool, args)
      if (result.isError) throw new Error(`${tool}: ${textOf(result)}`)
      return result.structuredContent as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
    },
    async say(tool: string, args: Record<string, unknown> = {}) {
      const result = await raw(tool, args)
      return { ok: !result.isError, text: textOf(result) }
    },
    async list() {
      const { models, note } = await service.call("list_models")
      return {
        ids: models.map((m: { id: string }) => m.id),
        default: models.find((m: { default: boolean }) => m.default)?.id,
        models,
        note: note as string | null,
      }
    },
    async session(name: string, model?: string) {
      const directory = join(dirs.workspaces, name)
      mkdirSync(directory, { recursive: true })
      const { id } = await client.createSession({
        title: name,
        location: { directory },
        ...(model ? { model: ids.toRef(model) } : {}),
      })
      return id
    },
    async settled(id: string) {
      for (let i = 0; i < 200; i++) {
        const s = await service.call("session_status", { session_id: id })
        if (s.state !== "working") return s
        await new Promise((r) => setTimeout(r, 100))
      }
      throw new Error("timed out")
    },
  }
  return service
}

const dataDir = () => mkdtempSync(join(tmpdir(), "ocs-models-"))
const lastModel = (g: Awaited<ReturnType<typeof fakes>>["main"]) =>
  g.completions().at(-1)?.body.model

describe.skipIf(!existsSync(BIN))("models changed while it runs", () => {
  it("adds a model that the next message, start and /model can use", async () => {
    const gateway = await fakes()
    const s = await start(gateway, dataDir())
    const id = await s.session("one")
    const added = await s.say("add_model", {
      gateway: "featherless",
      model: "moonshotai/Kimi-K3",
    })
    expect(added.text).toContain(
      "featherless/moonshotai/Kimi-K3 is in the list",
    )
    expect(added.text).toContain("It called a tool when it was tried.")
    expect(added.text).toContain("Context: 262,144 tokens")
    expect(added.text).toContain("$3 in and $15 out")
    const list = await s.list()
    expect(list.ids).toEqual([
      "fake/coder",
      "fake/small",
      "featherless/moonshotai/Kimi-K3",
    ])
    expect(list.note).toContain(
      "Changed with this service's tools, which win over its variables: added featherless/moonshotai/Kimi-K3.",
    )
    await s.call("send_message", {
      session_id: id,
      message: "hello",
      model: "featherless/moonshotai/Kimi-K3",
    })
    expect((await s.settled(id)).state).toBe("waiting")
    expect(lastModel(gateway.second)).toBe("moonshotai/Kimi-K3")
    expect((await s.client.getSession(id)).cost).toBeGreaterThan(0)

    await s.say("add_model", {
      gateway: "orq",
      model: "fake/extra",
      limits: { context: 200000, output: 9000 },
      price: { input: 1, output: 2 },
    })
    await s.call("run_command", {
      session_id: id,
      command: "/model fake/extra",
    })
    await s.call("send_message", { session_id: id, message: "again" })
    await s.settled(id)
    expect(lastModel(gateway.main)).toBe("fake/extra")
    const started = await s.call("start_session", {
      title: "New",
      task: "hi",
      model: "fake/extra",
    })
    expect((await s.settled(started.session_id)).state).toBe("waiting")
    expect(
      (await s.client.models()).find((m) => m.id === "fake/extra")?.limit,
    ).toMatchObject({ context: 200000, output: 9000 })
  }, 60_000)

  it("adds none that does not exist, calls no tool or cannot be told", async () => {
    const gateway = await fakes()
    const s = await start(gateway, dataDir())
    const add = (model: string, name = "orq") =>
      s.say("add_model", { gateway: name, model })
    const none = await add("fake/none")
    expect(none).toMatchObject({ ok: false })
    expect(none.text).toContain(
      "The gateway orq does not take fake/none: it answered 404",
    )
    const mute = await add("fake/mute")
    expect(mute).toMatchObject({ ok: false })
    expect(mute.text).toContain("did not call a tool when it was tried")
    // A 429 from one the gateway lists, and from one it does not.
    const loading = await add("fake/loading")
    expect(loading).toMatchObject({ ok: true })
    expect(loading.text).toContain("added untried")
    expect(loading.text).toContain("answered 429")
    const hidden = await add("fake/hidden")
    expect(hidden).toMatchObject({ ok: false })
    expect(hidden.text).toContain("could not be tried")
    const wrong = await add("featherless/moonshotai/Kimi-K3")
    expect(wrong.text).toContain("give gateway featherless")
    expect((await add("a/../../b")).text).toContain("not a model id")
    expect((await add("x", "https://evil.example")).ok).toBe(false)
    expect((await s.list()).ids).toEqual([
      "fake/coder",
      "fake/loading",
      "fake/small",
    ])
  }, 60_000)

  it("removes a model; a session that uses it is told, and goes on with another", async () => {
    const gateway = await fakes()
    const s = await start(gateway, dataDir())
    const id = await s.session("one", "fake/small")
    await s.call("send_message", { session_id: id, message: "hello" })
    await s.settled(id)

    expect((await s.say("remove_model", { id: "fake/coder" })).text).toContain(
      "set_default_model first",
    )
    expect((await s.say("remove_model", { id: "fake/other" })).text).toContain(
      "not in the list",
    )
    expect(await s.say("remove_model", { id: "fake/small" })).toMatchObject({
      ok: true,
    })
    expect((await s.list()).ids).toEqual(["fake/coder"])
    await s.call("send_message", { session_id: id, message: "still there?" })
    const told = await s.settled(id)
    expect(told.state).toBe("stalled")
    expect(told.pending_note).toContain("choose another model from list_models")

    await s.call("send_message", {
      session_id: id,
      message: "and now?",
      model: "fake/coder",
    })
    expect((await s.settled(id)).state).toBe("waiting")
    const last = gateway.main.completions().at(-1)!
    expect(last.body.model).toBe("fake/coder")
    // The conversation is still there.
    expect(JSON.stringify(last.body.messages)).toContain("echo: hello")
  }, 60_000)

  it("leaves a turn, a command and a permission prompt running through a change", async () => {
    const gateway = await fakes()
    const s = await start(gateway, dataDir())
    const [slow, asks, leaves] = await Promise.all([
      s.session("slow"),
      s.session("asks"),
      s.session("leaves", "fake/small"),
    ])
    const shell = (command: string) =>
      `[[tool:shell ${JSON.stringify({ command, description: "d" })}]]`
    await s.client.prompt(slow, "[[slow:4000]]", "steer")
    await s.client.prompt(asks, shell("echo asked"), "steer")
    await s.client.prompt(leaves, shell("sleep 2; echo left"), "steer")
    const prompt = async (id: string) => {
      for (;;) {
        const [p] = await s.client.permissions(id)
        if (p) return p.id
        await new Promise((r) => setTimeout(r, 50))
      }
    }
    const asked = await prompt(asks)
    await s.client.replyPermission(leaves, await prompt(leaves), "once")
    await new Promise((r) => setTimeout(r, 300))

    await s.say("add_model", { gateway: "orq", model: "fake/extra" })
    await s.say("set_default_model", { id: "fake/extra" })
    await s.say("remove_model", { id: "fake/small" })
    expect(await s.client.activeSessions()).toEqual(
      new Set([slow, asks, leaves]),
    )
    expect(await prompt(asks)).toBe(asked)
    await s.client.replyPermission(asks, asked, "once")
    for (const [id, text] of [
      [slow, "slow reply"],
      [asks, "done: asked"],
    ] as const) {
      const status = await s.settled(id)
      expect(status.state).toBe("waiting")
      expect(JSON.stringify(status.recent)).toContain(text)
    }
    // The one whose model went stops at its next step, and says why.
    const told = await s.settled(leaves)
    expect(told.state).toBe("stalled")
    expect(told.pending_note).toContain("choose another model")
  }, 60_000)

  it("keeps the changes over a restart, until they are dropped", async () => {
    const gateway = await fakes()
    const dir = dataDir()
    let s = await start(gateway, dir)
    // The gateway does not mark it for tools: it stays all the same.
    await s.say("add_model", {
      gateway: "featherless",
      model: "moonshotai/Kimi-K3.1-Pro",
    })
    await s.say("set_default_model", {
      id: "featherless/moonshotai/Kimi-K3.1-Pro",
    })
    await s.say("remove_model", { id: "fake/coder" })
    const changed = {
      ids: ["fake/small", "featherless/moonshotai/Kimi-K3.1-Pro"],
      default: "featherless/moonshotai/Kimi-K3.1-Pro",
    }
    expect(await s.list()).toMatchObject(changed)
    const saved = readFileSync(join(s.dirs.state, "models.json"), "utf8")
    expect(saved).not.toMatch(/k1|k2|http/)
    await s.stop()

    s = await start(gateway, dir)
    expect(await s.list()).toMatchObject(changed)
    const id = await s.session("one")
    await s.call("send_message", { session_id: id, message: "hello" })
    await s.settled(id)
    expect(lastModel(gateway.second)).toBe("moonshotai/Kimi-K3.1-Pro")
    await s.stop()

    // Without that gateway DEFAULT_MODEL is used, and the changes are kept.
    s = await start(gateway, dir, { onlyMain: true })
    const alone = await s.list()
    expect(alone).toMatchObject({
      ids: ["fake/coder", "fake/small"],
      default: "fake/coder",
    })
    expect(alone.note).toContain("not set up now: featherless")
    await s.stop()

    s = await start(gateway, dir)
    expect(await s.list()).toMatchObject(changed)
    expect((await s.say("reset_models")).text).toContain("fake/coder")
    const reset = await s.list()
    expect(reset).toMatchObject({
      ids: ["fake/coder", "fake/small"],
      default: "fake/coder",
    })
    expect(reset.note).not.toContain("Changed with")
    await s.stop()
    s = await start(gateway, dir)
    expect((await s.list()).ids).toEqual(["fake/coder", "fake/small"])
  }, 90_000)

  it("serves the tools behind the token only", async () => {
    const s = await start(await fakes(), dataDir())
    const names = async (authToken?: string) => {
      const server = createMcpHttpServer(
        { path: "/mcp", authToken, allowedHosts: [] },
        {
          backend: s.backend,
          healthy: async () => true,
          extraTools: modelTools(s.changes),
        },
        logger,
      )
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
      const { port } = server.address() as AddressInfo
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      })
      const text = await res.text()
      server.close()
      return [...text.matchAll(/"name":"([a-z_]+)"/g)].map((m) => m[1])
    }
    const own = ["add_model", "remove_model", "set_default_model"]
    const open = await names()
    expect(open).toContain("list_models")
    for (const name of own) expect(open).not.toContain(name)
    expect(await names("test-token-0123456789abcdef")).toEqual(
      expect.arrayContaining([...own, "reset_models"]),
    )
  }, 30_000)
})
