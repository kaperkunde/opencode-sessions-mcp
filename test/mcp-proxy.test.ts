import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { startEgressProxy, type EgressProxy } from "../src/opencode/proxy.ts"
import { createLogger } from "../src/log.ts"
import { startFakeMcp, type FakeMcp } from "./fake-mcp.ts"

const TOKEN = "the-pcp-token"
let pcp: FakeMcp
let proxy: EgressProxy
let url: string
beforeAll(async () => {
  pcp = await startFakeMcp({ token: TOKEN })
  proxy = await startEgressProxy({
    gateways: [{ name: "gateway", baseUrl: "http://127.0.0.1:1/v1" }],
    mcp: { url: pcp.url, token: TOKEN },
    logger: createLogger(() => {}),
  })
  url = proxy.mcpUrl!
})
afterAll(async () => {
  await proxy.close()
  await pcp.close()
})

const post = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: "Bearer the-agents-own",
      cookie: "a=b",
      ...headers,
    },
    body: JSON.stringify(body),
  })

describe("the egress proxy's MCP route", () => {
  it("is there only with PCP configured", async () => {
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/pcp\/mcp$/)
    const without = await startEgressProxy({
      gateways: [{ name: "gateway", baseUrl: "http://127.0.0.1:1/v1" }],
      logger: createLogger(() => {}),
    })
    expect(without.mcpUrl).toBeUndefined()
    const response = await fetch(without.baseUrl.replace(/v1$/, "pcp/mcp"), {
      method: "POST",
    })
    expect(response.status).toBe(404)
    await without.close()
  })

  it("adds the token, and passes MCP's headers both ways", async () => {
    const response = await post(
      { jsonrpc: "2.0", id: 1, method: "initialize" },
      {
        "mcp-protocol-version": "2025-11-25",
        "mcp-method": "initialize",
        "last-event-id": "7",
      },
    )
    expect(response.status).toBe(200)
    expect(response.headers.get("mcp-session-id")).toBe("session-1")
    expect(response.headers.get("mcp-protocol-version")).toBe("2025-11-25")
    expect(response.headers.get("set-cookie")).toBeNull()
    const seen = pcp.requests.at(-1)!
    expect(seen.headers).toMatchObject({
      authorization: `Bearer ${TOKEN}`,
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
      "mcp-method": "initialize",
      "last-event-id": "7",
    })
    expect(seen.headers.cookie).toBeUndefined()
    expect(seen.body).toMatchObject({ method: "initialize" })
  })

  it("makes a tools/list answer's schemas plain, and nothing else", async () => {
    const response = await post({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/list",
    })
    const { result } = (await response.json()) as {
      result: { tools: { name: string; inputSchema: object }[] }
    }
    expect(result.tools).toHaveLength(8)
    for (const tool of result.tools)
      expect(tool.inputSchema, tool.name).not.toHaveProperty("allOf")
  })

  it("streams an answer as it comes", async () => {
    const response = await post({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "slow", arguments: {} },
    })
    expect(response.headers.get("content-type")).toBe("text/event-stream")
    const reader = response.body!.getReader()
    const first = new TextDecoder().decode((await reader.read()).value)
    // The first event is here while PCP still holds the answer back.
    expect(first).toContain("working")
    pcp.release()
    let rest = ""
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      rest += new TextDecoder().decode(value)
    }
    expect(rest).toContain('"id":2')
  })

  it("passes GET's stream before its first event, and DELETE", async () => {
    const abort = new AbortController()
    const stream = await fetch(url, {
      headers: { accept: "text/event-stream", "mcp-session-id": "session-1" },
      signal: abort.signal,
    })
    expect(stream.status).toBe(200)
    abort.abort()
    const ended = await fetch(url, {
      method: "DELETE",
      headers: { "mcp-session-id": "session-1" },
    })
    expect(ended.status).toBe(200)
    expect(pcp.requests.at(-1)).toMatchObject({
      method: "DELETE",
      headers: {
        "mcp-session-id": "session-1",
        authorization: `Bearer ${TOKEN}`,
      },
    })
  })

  it("reaches the one configured address only", async () => {
    const before = pcp.requests.length
    const origin = url.replace(/\/pcp\/mcp$/, "")
    for (const path of [
      "/pcp/mcp/other",
      "/pcp/mcp?url=http://elsewhere",
      "/pcp/other",
      "/pcp/mcp/../admin",
    ])
      expect((await fetch(`${origin}${path}`)).status, path).toBe(404)
    expect((await fetch(url, { method: "PUT" })).status).toBe(405)
    expect(pcp.requests).toHaveLength(before)
    const response = await post({ jsonrpc: "2.0", id: 3, method: "ping" })
    expect(response.status).toBe(200)
    expect(pcp.requests.at(-1)!.path).toBe("/mcp")
  })

  it("follows no redirect with the token", async () => {
    const response = await post({ jsonrpc: "2.0", id: 4, method: "redirect" })
    expect(response.status).toBe(502)
    expect(response.headers.get("location")).toBeNull()
    expect(pcp.requests.map((r) => r.path)).not.toContain("/elsewhere")
  })

  it("says a refused token in its own words", async () => {
    const wrong = await startEgressProxy({
      gateways: [{ name: "gateway", baseUrl: "http://127.0.0.1:1/v1" }],
      mcp: { url: pcp.url, token: "wrong" },
      logger: createLogger(() => {}),
    })
    const response = await fetch(wrong.mcpUrl!, { method: "POST", body: "{}" })
    expect(response.status).toBe(401)
    expect(await response.text()).toContain("PCP_MCP_TOKEN")
    await wrong.close()
  })
})
