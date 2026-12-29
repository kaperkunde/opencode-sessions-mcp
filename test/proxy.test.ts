import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { startEgressProxy, type EgressProxy } from "../src/opencode/proxy.ts"
import { createLogger } from "../src/vendor/agent-sessions/log.ts"
import { startFakeGateway, type FakeGateway } from "./fake-openai.ts"

let gateway: FakeGateway
let proxy: EgressProxy
beforeAll(async () => {
  gateway = await startFakeGateway({ key: "the-real-key" })
  proxy = await startEgressProxy({
    upstream: gateway.url,
    apiKey: "the-real-key",
    logger: createLogger(() => {}),
  })
})
afterAll(async () => {
  await proxy.close()
  await gateway.close()
})

describe("the egress proxy", () => {
  it("listens on loopback only", () => {
    expect(proxy.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/)
  })

  it("replaces whatever key opencode sent with the real one", async () => {
    const response = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer placeholder",
        cookie: "a=b",
      },
      body: JSON.stringify({
        model: "fake/coder",
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    expect(response.status).toBe(200)
    const last = gateway.requests.at(-1)!
    expect(last.authorization).toBe("Bearer the-real-key")
    expect(proxy.state.lastStatus).toBe(200)
  })

  it("streams", async () => {
    const response = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "fake/coder",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    const text = await response.text()
    expect(text).toContain("data: ")
    expect(text).toContain("[DONE]")
  })

  it("passes only the OpenAI-compatible routes", async () => {
    for (const [method, path] of [
      ["GET", "/_requests"],
      ["GET", "/v1/../_requests"],
      ["DELETE", "/v1/models"],
      ["GET", "/v1/files"],
      ["POST", "/v2/chat/completions"],
    ] as const) {
      const response = await fetch(
        `${proxy.baseUrl.replace(/\/v1$/, "")}${path}`,
        {
          method,
        },
      )
      expect(response.status, `${method} ${path}`).toBe(404)
    }
    const models = await fetch(`${proxy.baseUrl}/models`)
    expect(models.status).toBe(200)
  })
})
