import type { AddressInfo } from "node:net"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Server } from "node:http"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { opencodeBackend } from "../src/backend.ts"
import { Environments } from "../src/environments.ts"
import { createMcpHttpServer } from "../src/http.ts"
import { createLogger } from "../src/log.ts"
import { OpencodeClient } from "../src/opencode/client.ts"
import { Workspaces } from "../src/workspaces.ts"
import { startFakeOpencode, type FakeOpencode } from "./fake-opencode.ts"

/** The HTTP server: /health, the MCP door and the plain-HTTP door. */

const TOKEN = "test-token-0123456789abcdef"
let fake: FakeOpencode
let server: Server
let base: string

beforeAll(async () => {
  fake = await startFakeOpencode()
  const client = new OpencodeClient(fake.url, fake.password)
  const backend = opencodeBackend({
    client,
    version: "0.1.0",
    opencodeVersion: "2.7.0",
    workspaces: new Workspaces(client, "/data/workspaces", () => "ocs-t"),
    environments: new Environments(mkdtempSync(join(tmpdir(), "ocs-env-"))),
  })
  server = createMcpHttpServer(
    { path: "/mcp", authToken: TOKEN, allowedHosts: [] },
    { backend, healthy: async () => true },
    createLogger(() => {}),
  )
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(async () => {
  await new Promise((r) => server.close(r))
  await fake.close()
})

const auth = { authorization: `Bearer ${TOKEN}` }

async function mcp(body: unknown, headers: Record<string, string> = auth) {
  return fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      ...headers,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  })
}

async function rpc(method: string, params: unknown = {}) {
  const res = await mcp({ jsonrpc: "2.0", id: 1, method, params })
  expect(res.status).toBe(200)
  const text = await res.text()
  const json = text.startsWith("{")
    ? text
    : text
        .split("\n")
        .find((l) => l.startsWith("data: "))!
        .slice(6)
  return JSON.parse(json) as { result: Record<string, any> } // eslint-disable-line @typescript-eslint/no-explicit-any
}

describe("the HTTP server", () => {
  it("answers health", async () => {
    const res = await fetch(`${base}/health`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: "ok" })
  })

  it("serves the package's MCP tools behind the token", async () => {
    expect(
      (await mcp({ jsonrpc: "2.0", id: 1, method: "tools/list" }, {})).status,
    ).toBe(401)
    const { result } = await rpc("tools/list")
    const names = result.tools.map((t: { name: string }) => t.name)
    expect(names).toHaveLength(22)
    expect(names).toEqual(
      expect.arrayContaining([
        "provider_info",
        "delete_session",
        "list_models",
        "token_usage",
      ]),
    )
    const notes = result.tools.find(
      (t: { name: string }) => t.name === "compact_session",
    ).description
    expect(notes).toContain("opencode's compaction takes no instructions")
    const call = await rpc("tools/call", {
      name: "list_models",
      arguments: {},
    })
    expect(call.result.structuredContent.models[0].id).toBe("fake/coder")
  })

  it("serves the plain-HTTP door behind the same token", async () => {
    expect((await fetch(`${base}/api/sessions-v0/provider`)).status).toBe(401)
    const res = await fetch(`${base}/api/sessions-v0/provider`, {
      headers: auth,
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ provider: "self_hosted" })
  })

  it("refuses a host it does not know, and paths it does not serve", async () => {
    const res = await fetch(`${base}/api/sessions-v0/provider`, {
      headers: { ...auth, origin: "https://evil.example" },
    })
    expect(res.status).toBe(403)
    expect((await fetch(`${base}/`)).status).toBe(404)
    expect((await fetch(`${base}/api/other`, { headers: auth })).status).toBe(
      404,
    )
  })
})
