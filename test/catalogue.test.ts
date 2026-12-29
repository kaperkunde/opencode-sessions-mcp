import { afterAll, beforeAll, describe, expect, it } from "vitest"

import type { Gateway } from "../src/config.ts"
import { createLogger } from "../src/log.ts"
import { buildCatalogue } from "../src/opencode/catalogue.ts"
import { startEgressProxy, type EgressProxy } from "../src/opencode/proxy.ts"
import { startFakeGateway, type FakeGateway } from "./fake-openai.ts"

const logger = createLogger(() => {})
let orq: FakeGateway
let featherless: FakeGateway
let proxy: EgressProxy

// Like ORQ: its list names part of what it routes, ids only.
const ORQ: Gateway = {
  name: "orq",
  baseUrl: "",
  apiKey: "k1",
  models: ["openai/gpt-5.4-mini", "anthropic/claude-sonnet-4-6"],
  discover: true,
}
// Like Featherless: records with tool use, image input and prices.
const FEATHERLESS: Gateway = {
  name: "featherless",
  baseUrl: "",
  apiKey: "k2",
  models: ["moonshotai/Kimi-K3", "moonshotai/Kimi-K3.1-Pro"],
  discover: false,
}

beforeAll(async () => {
  orq = await startFakeGateway({
    key: "k1",
    models: ["openai/gpt-5.4-mini", "nvidia/odd-one"],
  })
  featherless = await startFakeGateway({
    key: "k2",
    records: [
      {
        id: "moonshotai/Kimi-K3",
        context_length: 262144,
        features: { tool_use: true },
        price: { input: 3, output: 15 },
      },
      {
        id: "moonshotai/Kimi-K3.1-Pro",
        features: { image_input: true },
        price: { input: 2, output: 10 },
      },
      {
        id: "deepseek-ai/DeepSeek-V4-Flash",
        features: { tool_use: true },
        price: { input: 0.14, output: 0.28 },
      },
      { id: "some/base-model", features: {} },
    ],
  })
  ORQ.baseUrl = orq.url
  FEATHERLESS.baseUrl = featherless.url
  proxy = await startEgressProxy({ gateways: [ORQ, FEATHERLESS], logger })
})
afterAll(async () => {
  await proxy.close()
  await orq.close()
  await featherless.close()
})

describe("the catalogue", () => {
  it("lists every model named, whatever a partial /models says, and what it adds", async () => {
    const { models, notes } = await buildCatalogue({
      gateways: [ORQ, FEATHERLESS],
      defaultModel: "openai/gpt-5.4-mini",
      prices: { "openai/gpt-5.4-mini": { input: 0.25, output: 2 } },
      probe: false,
      proxy,
      logger,
    })
    expect(models.map((m) => [m.id, m.source])).toEqual([
      ["anthropic/claude-sonnet-4-6", "listed"],
      ["openai/gpt-5.4-mini", "listed"],
      ["nvidia/odd-one", "discovered"],
      ["featherless/moonshotai/Kimi-K3", "listed"],
    ])
    const mini = models.find((m) => m.id === "openai/gpt-5.4-mini")!
    expect(mini).toMatchObject({
      providerID: "gateway",
      price: { input: 0.25, output: 2 },
      tools: null,
    })
    expect(models.find((m) => m.id.endsWith("Kimi-K3"))).toMatchObject({
      providerID: "gateway-featherless",
      model: "moonshotai/Kimi-K3",
      context: 262144,
      tools: true,
      vision: false,
      price: { input: 3, output: 15 },
    })
    expect(notes).toEqual([
      "featherless/moonshotai/Kimi-K3.1-Pro: left out, featherless does not mark it for tool use (PROBE_MODELS=on tries it).",
    ])
  })

  it("adds only a gateway's tool-capable models when it discovers", async () => {
    const { models } = await buildCatalogue({
      gateways: [ORQ, { ...FEATHERLESS, models: [], discover: true }],
      defaultModel: "featherless/moonshotai/Kimi-K3",
      prices: {},
      probe: false,
      proxy,
      logger,
    })
    expect(
      models.filter((m) => m.gateway === "featherless").map((m) => m.id),
    ).toEqual([
      "featherless/moonshotai/Kimi-K3",
      "featherless/deepseek-ai/DeepSeek-V4-Flash",
    ])
  })

  it("keeps a model that calls the tool when tried, and drops one that does not", async () => {
    const broken: Gateway = {
      name: "broken",
      baseUrl: "http://127.0.0.1:9/v1",
      models: ["x/y"],
      discover: true,
    }
    const p = await startEgressProxy({
      gateways: [ORQ, FEATHERLESS, broken],
      logger,
    })
    try {
      const { models, notes } = await buildCatalogue({
        gateways: [ORQ, FEATHERLESS, broken],
        defaultModel: "openai/gpt-5.4-mini",
        prices: {},
        probe: true,
        proxy: p,
        logger,
      })
      // Tried, Kimi-K3.1-Pro calls the tool: listed after all.
      expect(models.map((m) => m.id)).toEqual([
        "anthropic/claude-sonnet-4-6",
        "openai/gpt-5.4-mini",
        "nvidia/odd-one",
        "featherless/moonshotai/Kimi-K3",
        "featherless/moonshotai/Kimi-K3.1-Pro",
      ])
      expect(models.find((m) => m.id.endsWith("K3.1-Pro"))).toMatchObject({
        tools: true,
        probe: "passed",
        vision: true,
      })
      expect(notes.join("\n")).toContain(
        "broken/x/y: left out, it did not call a tool when tried",
      )
      expect(notes.join("\n")).toContain(
        "broken: its model list did not answer",
      )
    } finally {
      await p.close()
    }
  })
})
