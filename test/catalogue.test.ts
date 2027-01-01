import { afterAll, beforeAll, describe, expect, it } from "vitest"

import type { Gateway } from "../src/config.ts"
import { createLogger } from "../src/log.ts"
import {
  LATER_DELAYS_MS,
  PROBE_MAX_TOKENS,
  ProbeCache,
  buildCatalogue,
  limitsOf,
} from "../src/opencode/catalogue.ts"
import { USER_AGENT } from "../src/version.ts"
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
        max_completion_tokens: 32768,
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
      output: 32768,
      contextFrom: "gateway",
      tools: true,
      vision: false,
      price: { input: 3, output: 15 },
    })
    expect(mini).toMatchObject({
      context: 128000,
      output: 8192,
      contextFrom: null,
    })
    expect(notes).toEqual([
      "featherless/moonshotai/Kimi-K3.1-Pro: left out, featherless does not mark it for tool use (PROBE_MODELS=on tries it).",
      "No context known for anthropic/claude-sonnet-4-6, openai/gpt-5.4-mini, nvidia/odd-one: opencode assumes 128,000 tokens (MODEL_LIMITS sets it).",
    ])
    // Not Node's own user agent, which Featherless answers 404 "Gone.".
    expect(
      featherless.requests
        .filter((r) => r.path.includes("/models/"))
        .every((r) => r.userAgent === USER_AGENT),
    ).toBe(true)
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

  it("keeps a model that calls the tool when tried, and one that could not answer", async () => {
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
        probeCache: new ProbeCache(null),
      })
      // Tried, Kimi-K3.1-Pro calls the tool: listed after all.
      expect(models.map((m) => m.id)).toEqual([
        "anthropic/claude-sonnet-4-6",
        "openai/gpt-5.4-mini",
        "nvidia/odd-one",
        "featherless/moonshotai/Kimi-K3",
        "featherless/moonshotai/Kimi-K3.1-Pro",
        "broken/x/y",
      ])
      expect(models.find((m) => m.id.endsWith("K3.1-Pro"))).toMatchObject({
        tools: true,
        probe: "passed",
        vision: true,
      })
      // It did not answer: listed untried, not dropped.
      expect(models.at(-1)!.probe).toBe("inconclusive")
      expect(notes.join("\n")).toContain("Listed untried (no clear answer")
      expect(notes.join("\n")).toContain(
        "broken: its model list did not answer",
      )
    } finally {
      await p.close()
    }
  })

  it("probes tiny, a few at once, keeps what it found, and drops a model that answers in text", async () => {
    const g = await startFakeGateway({ key: "k", noTools: ["no/tools"] })
    const gw: Gateway = {
      name: "gateway",
      baseUrl: g.url,
      apiKey: "k",
      models: ["a/one", "b/two", "c/three", "d/four", "e/five", "no/tools"],
      discover: false,
    }
    const p = await startEgressProxy({ gateways: [gw], logger })
    const cache = new ProbeCache(null)
    try {
      const first = await buildCatalogue({
        gateways: [gw],
        defaultModel: "a/one",
        prices: {},
        probe: true,
        proxy: p,
        logger,
        probeCache: cache,
      })
      expect(first.models.map((m) => m.id)).not.toContain("no/tools")
      expect(first.notes.join("\n")).toContain(
        "no/tools: left out, it did not call a tool when tried",
      )
      const probes = g.completions()
      expect(probes).toHaveLength(6)
      for (const r of probes) {
        expect(r.body.max_tokens).toBe(PROBE_MAX_TOKENS)
        expect(r.body.tools).toHaveLength(1)
      }
      // Again in the same container: nothing is tried twice.
      await buildCatalogue({
        gateways: [gw],
        defaultModel: "a/one",
        prices: {},
        probe: true,
        proxy: p,
        logger,
        probeCache: cache,
      })
      expect(g.completions()).toHaveLength(6)
    } finally {
      await p.close()
      await g.close()
    }
  })

  it("says once that a gateway is out of credit, and lists its models untried", async () => {
    const broke = await startFakeGateway({
      key: "k",
      status: 402,
      records: Array.from({ length: 12 }, (_, i) => ({
        id: `org/model-${i}`,
        context_length: 32768,
        features: { tool_use: true },
      })),
    })
    const gw: Gateway = {
      name: "featherless",
      baseUrl: broke.url,
      apiKey: "k",
      models: Array.from({ length: 12 }, (_, i) => `org/model-${i}`),
      discover: false,
    }
    const main: Gateway = { ...ORQ, models: [], discover: false }
    const p = await startEgressProxy({ gateways: [main, gw], logger })
    try {
      const { models, notes } = await buildCatalogue({
        gateways: [main, gw],
        defaultModel: "openai/gpt-5.4-mini",
        prices: {},
        probe: true,
        proxy: p,
        logger,
        probeCache: new ProbeCache(null),
      })
      const theirs = models.filter((m) => m.gateway === "featherless")
      expect(theirs).toHaveLength(12)
      expect(theirs.every((m) => m.probe === "refused")).toBe(true)
      expect(notes.filter((n) => n.includes("out of credit"))).toEqual([
        "featherless is out of credit (402) when its models were tried: they are listed untried.",
      ])
      // At most the probes already under way when the first 402 came.
      expect(broke.completions().length).toBeLessThanOrEqual(4)
      // Their 32k context is said to be small, and their output fits it.
      expect(notes[0]).toMatch(/^Small context for agent work/)
      expect(theirs[0]).toMatchObject({ context: 32768, output: 8192 })
    } finally {
      await p.close()
      await broke.close()
    }
  })
})

describe("a probe answered 429", () => {
  const run = async (busy: Record<string, number>) => {
    // Neither is marked for tools: only a passed probe lists them.
    const g = await startFakeGateway({
      key: "k",
      busy,
      records: ["a/main", "b/slow", "c/fine"].map((id) => ({
        id,
        features: {},
      })),
    })
    const gw: Gateway = {
      name: "gateway",
      baseUrl: g.url,
      apiKey: "k",
      models: ["a/main", "b/slow", "c/fine"],
      discover: false,
    }
    const p = await startEgressProxy({ gateways: [gw], logger })
    const waits: number[] = []
    const catalogue = await buildCatalogue({
      gateways: [gw],
      defaultModel: "a/main",
      prices: {},
      probe: true,
      proxy: p,
      logger,
      probeCache: new ProbeCache(null),
      wait: async (ms) => void waits.push(ms),
    })
    const close = async () => {
      await p.close()
      await g.close()
    }
    return Object.assign(catalogue, { waits, close, g })
  }
  const ids = (models: { id: string }[]) => models.map((m) => m.id)

  it("is made again, after Retry-After at least", async () => {
    const c = await run({ "b/slow": 2 })
    expect(ids(c.models)).toEqual(["a/main", "b/slow", "c/fine"])
    // The fake's Retry-After is 2 s: more than the first wait, less than the second.
    expect(c.waits).toEqual([2000, 3000])
    expect(c.pending).toEqual([])
    await c.close()
  })

  it("leaves a model for later, then lists it once it passes", async () => {
    const c = await run({ "b/slow": 4 })
    expect(ids(c.models)).toEqual(["a/main", "c/fine"])
    expect(ids(c.pending)).toEqual(["b/slow"])
    expect(c.notes.join(" ")).toContain("b/slow: left out for now")
    await c.retry()
    expect(ids(c.models)).toEqual(["a/main", "b/slow", "c/fine"])
    expect(c.models[1]).toMatchObject({ probe: "passed", tools: true })
    expect(c.pending).toEqual([])
    expect(c.notes.join(" ")).not.toContain("b/slow: left out")
    await c.close()
  })

  it("gives up in the end, a few hours on", async () => {
    const c = await run({ "b/slow": 1000 })
    await c.retry()
    expect(ids(c.pending)).toEqual(["b/slow"])
    expect(c.waits.slice(2)).toEqual(LATER_DELAYS_MS)
    expect(c.notes.join(" ")).toContain("when the service restarts")
    await c.close()
  })
})

describe("limits", () => {
  it("cap the output so a prompt and its answer fit", () => {
    expect(limitsOf(undefined, { context: 32768, output: null })).toEqual({
      context: 32768,
      output: 8192,
      from: "gateway",
    })
    expect(limitsOf(undefined, { context: 262144, output: 32768 })).toEqual({
      context: 262144,
      output: 32768,
      from: "gateway",
    })
    expect(limitsOf(undefined, { context: 16384, output: 16384 }).output).toBe(
      4096,
    )
    // Never below 2048 where there is room; half a tiny context.
    expect(limitsOf(undefined, { context: 6000, output: null }).output).toBe(
      2048,
    )
    expect(limitsOf(undefined, { context: 2048, output: null }).output).toBe(
      1024,
    )
    expect(limitsOf(undefined, { context: null, output: null })).toEqual({
      context: 128000,
      output: 8192,
      from: null,
    })
  })

  it("take MODEL_LIMITS as given, over the gateway's", () => {
    expect(
      limitsOf(
        { context: 32768, output: 2000 },
        { context: 8192, output: 4096 },
      ),
    ).toEqual({ context: 32768, output: 2000, from: "MODEL_LIMITS" })
    expect(
      limitsOf({ context: 1000000 }, { context: null, output: null }),
    ).toEqual({
      context: 1000000,
      output: 8192,
      from: "MODEL_LIMITS",
    })
  })
})
