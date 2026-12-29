import { existsSync, mkdtempSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { OpencodeClient } from "../../src/opencode/client.ts"
import {
  layout,
  prepare,
  startOpencode,
  waitReady,
  type Started,
} from "../../src/opencode/process.ts"
import { startEgressProxy, type EgressProxy } from "../../src/opencode/proxy.ts"
import {
  opencodeSettings,
  type PermissionMode,
} from "../../src/opencode/settings.ts"
import { buildCatalogue } from "../../src/opencode/catalogue.ts"
import { opencodeBackend } from "../../src/backend.ts"
import { Environments } from "../../src/environments.ts"
import { Workspaces } from "../../src/workspaces.ts"
import type { Gateway } from "../../src/config.ts"
import { ModelIds } from "../../src/models.ts"
import { callSessionTool, sessionTools } from "@kaperkunde/agent-sessions/mcp"
import { createLogger } from "../../src/log.ts"
import { PCP_TOOLS, startFakeMcp, type FakeMcp } from "../fake-mcp.ts"
import { startFakeGateway, type FakeGateway } from "../fake-openai.ts"

/**
 * PCP's tools in the real opencode (the pinned binary), with a fake PCP
 * behind the egress proxy: the config is one opencode takes, the tools have
 * the names the permission rules use, and each mode asks what it says.
 * Skipped when the binary is not there.
 */

const BIN =
  process.env.OPENCODE_BIN ??
  resolve(import.meta.dirname, "../../.opencode/bin/opencode")
const KEY = "fake-gateway-key-for-pcp-tests"
const TOKEN = "fake-pcp-token-for-tests"
const logger = createLogger(process.env.OCS_LIVE_LOG ? undefined : () => {})

async function start(mode: PermissionMode) {
  const gateway: FakeGateway = await startFakeGateway({ key: KEY })
  const pcp: FakeMcp = await startFakeMcp({ token: TOKEN })
  const gateways: Gateway[] = [
    {
      name: "gateway",
      baseUrl: gateway.url,
      apiKey: KEY,
      models: ["fake/coder"],
      discover: false,
    },
  ]
  const proxy: EgressProxy = await startEgressProxy({
    gateways,
    mcp: { url: pcp.url, token: TOKEN },
    logger,
  })
  const ids = new ModelIds(gateways)
  const catalogue = await buildCatalogue({
    gateways,
    defaultModel: "fake/coder",
    prices: {},
    probe: false,
    proxy,
    logger,
  })
  const dirs = layout(mkdtempSync(join(tmpdir(), "ocs-pcp-")))
  const settings = opencodeSettings({
    providers: [
      {
        providerID: "gateway",
        name: "gateway",
        baseUrl: proxy.baseUrlOf("gateway"),
      },
    ],
    defaultModel: ids.toRef("fake/coder"),
    models: catalogue.models,
    permissionMode: mode,
    pcpUrl: proxy.mcpUrl,
  })
  expect(JSON.stringify(settings)).not.toContain(TOKEN)
  const env = await prepare({
    layout: dirs,
    settings,
    env: { ...process.env, NODE_ENV: "test" },
    logger,
  })
  const repo = join(dirs.workspaces, "repo")
  mkdirSync(repo, { recursive: true })
  const opencode: Started = await startOpencode({
    bin: BIN,
    cwd: dirs.workspaces,
    env,
    logger,
  })
  const client = new OpencodeClient(opencode.url, opencode.password)
  await waitReady(
    async () => (await client.defaultModel()) !== null,
    logger,
    30_000,
  )
  const backend = opencodeBackend({
    client,
    workspaces: new Workspaces(client, dirs.workspaces, () => "ocs-pcp"),
    environments: new Environments(dirs.state),
    pollMs: 200,
    version: "0.1.0",
    opencodeVersion: await client.version(),
    gateway: proxy.states,
    ids,
    catalogue,
  })

  async function call(tool: string, args: Record<string, unknown>) {
    const result = await callSessionTool(sessionTools(backend), tool, args, {
      report: () => {},
    })
    if (result.isError)
      throw new Error(`${tool}: ${JSON.stringify(result.content)}`)
    return result.structuredContent as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
  }

  /** Sends the message and waits until the turn ends or asks. */
  async function send(message: string) {
    const session = await client.createSession({
      title: "pcp",
      location: { directory: repo },
    })
    await call("send_message", { session_id: session.id, message })
    const started = Date.now()
    for (;;) {
      const status = await call("session_status", { session_id: session.id })
      if (status.state !== "working") return { id: session.id, status }
      if (Date.now() - started > 30_000) throw new Error("timed out")
      await new Promise((r) => setTimeout(r, 200))
    }
  }

  return {
    gateway,
    pcp,
    call,
    send,
    async close() {
      opencode.child.kill("SIGTERM")
      await proxy.close()
      await gateway.close()
      await pcp.close()
    },
  }
}

async function until(what: () => boolean, ms = 20_000) {
  const started = Date.now()
  while (!what()) {
    if (Date.now() - started > ms) throw new Error("timed out")
    await new Promise((r) => setTimeout(r, 200))
  }
}

const toolCall = (name: string) => `[[tool:pcp_${name} {}]]`
const called = (pcp: FakeMcp) =>
  pcp.requests
    .filter((r) => r.body.method === "tools/call")
    .map((r) => (r.body.params as { name: string }).name)

describe.skipIf(!existsSync(BIN))("PCP's tools in opencode itself", () => {
  describe("in edits mode", () => {
    let run: Awaited<ReturnType<typeof start>>
    beforeAll(async () => {
      run = await start("edits")
    }, 90_000)
    afterAll(() => run?.close())

    it("offers each tool as pcp_<tool> and runs them all unasked", async () => {
      for (const tool of PCP_TOOLS) {
        const { status } = await run.send(toolCall(tool))
        expect(status.state, tool).toBe("waiting")
      }
      expect(called(run.pcp)).toEqual(PCP_TOOLS)
      const offered = (
        run.gateway.completions()[0]!.body.tools as {
          function: { name: string }
        }[]
      ).map((t) => t.function.name)
      expect(offered).toEqual(
        expect.arrayContaining(PCP_TOOLS.map((tool) => `pcp_${tool}`)),
      )
      // As a model gets them: no schema Anthropic would refuse.
      for (const r of run.gateway.completions())
        for (const tool of r.body.tools as {
          function: { parameters: Record<string, unknown> }
        }[]) {
          expect(tool.function.parameters.type).toBe("object")
          for (const key of ["allOf", "anyOf", "oneOf"])
            expect(tool.function.parameters).not.toHaveProperty(key)
        }
      // The token is the proxy's alone.
      expect(run.pcp.requests.length).toBeGreaterThan(0)
      expect(
        run.pcp.requests.every(
          (r) => r.headers.authorization === `Bearer ${TOKEN}`,
        ),
      ).toBe(true)
      expect(JSON.stringify(run.gateway.requests)).not.toContain(TOKEN)
    }, 120_000)

    it("starts a background subagent unasked", async () => {
      const input = {
        agent: "general",
        description: "look",
        prompt: "sub-task",
        background: true,
      }
      const { status } = await run.send(
        `[[tool:subagent ${JSON.stringify(input)}]]`,
      )
      expect(status.state).toBe("waiting")
      // It ran: the subagent's own task reached the model.
      await until(() =>
        run.gateway.completions().some((r) => {
          const messages = r.body.messages as { content?: unknown }[]
          return JSON.stringify(messages.at(-1)!.content).includes("sub-task")
        }),
      )
    }, 60_000)
  })

  describe("in ask mode", () => {
    let run: Awaited<ReturnType<typeof start>>
    beforeAll(async () => {
      run = await start("ask")
    }, 90_000)
    afterAll(() => run?.close())

    it("runs the reading tools unasked", async () => {
      for (const tool of ["search", "execute_read", "run_read"]) {
        const { status } = await run.send(toolCall(tool))
        expect(status.state, tool).toBe("waiting")
      }
      expect(called(run.pcp)).toEqual(["search", "execute_read", "run_read"])
    }, 90_000)

    it("asks before the others, and runs one once allowed", async () => {
      for (const tool of PCP_TOOLS.filter(
        (t) => !["search", "execute_read", "run_read"].includes(t),
      )) {
        const { id, status } = await run.send(toolCall(tool))
        expect(status.state, tool).toBe("needs_permission")
        expect(status.pending_permission.tool).toBe(`pcp_${tool}`)
        expect(called(run.pcp)).not.toContain(tool)
        await run.call("answer_permission", {
          session_id: id,
          request_id: status.pending_permission.request_id,
          decision: "deny",
        })
      }
      const { id, status } = await run.send(toolCall("execute_write"))
      await run.call("answer_permission", {
        session_id: id,
        request_id: status.pending_permission.request_id,
        decision: "allow",
        expected_input: status.pending_permission.input,
      })
      await until(() => called(run.pcp).includes("execute_write"))
    }, 120_000)
  })
})
