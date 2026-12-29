import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { startEgressProxy, type EgressProxy } from "../src/opencode/proxy.ts"
import { createLogger } from "../src/log.ts"
import { startFakeGateway, type FakeGateway } from "./fake-openai.ts"

let gateway: FakeGateway
let second: FakeGateway
let proxy: EgressProxy
beforeAll(async () => {
  gateway = await startFakeGateway({ key: "the-real-key" })
  second = await startFakeGateway({
    key: "the-second-key",
    records: [
      {
        id: "moonshotai/Kimi-K3",
        features: { tool_use: true },
        price: { input: 3, output: 15 },
      },
    ],
  })
  proxy = await startEgressProxy({
    gateways: [
      { name: "gateway", baseUrl: gateway.url, apiKey: "the-real-key" },
      { name: "featherless", baseUrl: second.url, apiKey: "the-second-key" },
    ],
    logger: createLogger(() => {}),
  })
})
afterAll(async () => {
  await proxy.close()
  await gateway.close()
  await second.close()
})

const chat = (base: string, content: string) =>
  fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer x" },
    body: JSON.stringify({
      model: "moonshotai/Kimi-K3",
      messages: [{ role: "user", content }],
    }),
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

  it("sends a second gateway's requests there, with its own key", async () => {
    const base = proxy.baseUrlOf("featherless")
    expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/g\/featherless\/v1$/)
    expect((await chat(base, "hi")).status).toBe(200)
    expect(second.requests.at(-1)!.authorization).toBe("Bearer the-second-key")
    const record = await fetch(`${base}/models/moonshotai/Kimi-K3`)
    expect(await record.json()).toMatchObject({
      features: { tool_use: true },
      pricing: { input: 3, output: 15 },
    })
    const unknown = await fetch(
      `${proxy.baseUrl.replace(/\/v1$/, "")}/g/other/v1/models`,
    )
    expect(unknown.status).toBe(404)
  })

  it("says a refusal in its own words, naming the gateway", async () => {
    const credit = await chat(proxy.baseUrlOf("featherless"), "[[status:402]]")
    expect(credit.status).toBe(402)
    const body = (await credit.json()) as {
      error: { message: string; code: string }
    }
    expect(body.error.message).toBe(
      "The gateway featherless is out of credit (402): add credit there, or switch to another model.",
    )
    expect(body.error.code).toBe("insufficient_quota")
    expect(JSON.stringify(body)).not.toContain("own words")
    expect(proxy.states.get("featherless")!.refusal).toMatchObject({
      status: 402,
    })

    const limit = await chat(proxy.baseUrl, "[[status:429]]")
    expect(limit.status).toBe(429)
    expect(limit.headers.get("retry-after")).toBe("30")
    expect(
      ((await limit.json()) as { error: { message: string } }).error.message,
    ).toMatch(/^The gateway gateway answered 429/)
    expect(proxy.state.refusal).toMatchObject({ status: 429, retryAfter: 30 })
    await chat(proxy.baseUrl, "fine again")
    expect(proxy.state.refusal).toBeNull()
  })

  it("calls a gateway for this server, with its key, and its routes only", async () => {
    const { status, json } = await proxy.call(
      "featherless",
      "GET",
      "/models/moonshotai/Kimi-K3",
    )
    expect(status).toBe(200)
    expect(json).toMatchObject({ id: "moonshotai/Kimi-K3" })
    await expect(proxy.call("featherless", "GET", "/files")).rejects.toThrow()
    await expect(proxy.call("nope", "GET", "/models")).rejects.toThrow()
  })
})
