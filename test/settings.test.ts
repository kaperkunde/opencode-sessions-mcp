import { describe, expect, it } from "vitest"

import { ConfigError, loadConfig } from "../src/config.ts"
import { ModelIds } from "../src/models.ts"
import type { CatalogueModel } from "../src/opencode/catalogue.ts"
import { opencodeSettings, permissionRules } from "../src/opencode/settings.ts"

const base = {
  GATEWAY_BASE_URL: "https://my.orq.ai/v3/router",
  DEFAULT_MODEL: "openai/gpt-5.4-mini",
  MCP_AUTH_TOKEN: "x".repeat(32),
}

const pcpAt = (url: string) => ({ PCP_MCP_URL: url, PCP_MCP_TOKEN: "t" })

describe("config", () => {
  it("reads the gateway, the model and the defaults", () => {
    const config = loadConfig(base)
    expect(config).toMatchObject({
      gateways: [
        {
          name: "gateway",
          baseUrl: "https://my.orq.ai/v3/router",
          models: [],
          discover: true,
        },
      ],
      defaultModel: "openai/gpt-5.4-mini",
      prices: {},
      probeModels: false,
      permissionMode: "edits",
      port: 8080,
      agentUid: 10002,
      serviceUid: 10001,
    })
  })

  it.each([
    [{ GATEWAY_BASE_URL: undefined }, /GATEWAY_BASE_URL/],
    [{ GATEWAY_BASE_URL: "ftp://x" }, /GATEWAY_BASE_URL/],
    [{ GATEWAY_BASE_URL: "https://user:pw@x/v1" }, /GATEWAY_BASE_URL/],
    [{ DEFAULT_MODEL: "a b" }, /DEFAULT_MODEL/],
    [{ MODELS: "ok,not ok" }, /MODELS/],
    [{ PERMISSION_MODE: "yolo" }, /PERMISSION_MODE/],
    [{ WORKSPACE_REPO: "not a repo" }, /WORKSPACE_REPO/],
    [{ MCP_AUTH_TOKEN: undefined }, /MCP_AUTH_TOKEN/],
    [{ AGENT_UID: "10001" }, /different users/],
    [{ GATEWAY_NAME: "Orq AI" }, /GATEWAY_NAME/],
    [{ GATEWAY2_BASE_URL: "https://api.featherless.ai/v1" }, /GATEWAY2_NAME/],
    [{ GATEWAY2_NAME: "featherless" }, /GATEWAY2_BASE_URL/],
    [
      { GATEWAY2_NAME: "gateway", GATEWAY2_BASE_URL: "https://x/v1" },
      /another gateway/,
    ],
    [
      {
        GATEWAY2_NAME: "openai",
        GATEWAY2_BASE_URL: "https://x/v1",
        MODELS: "openai/gpt-5.4",
      },
      /first part/,
    ],
    [
      {
        GATEWAY2_NAME: "f",
        GATEWAY2_BASE_URL: "https://x/v1",
        GATEWAY2_DISCOVER: "yes",
      },
      /GATEWAY2_DISCOVER/,
    ],
    [{ PRICES: "openai/gpt-5.4-mini=cheap" }, /PRICES/],
    [{ PROBE_MODELS: "1" }, /PROBE_MODELS/],
    [{ MODEL_LIMITS: "a/b=big" }, /MODEL_LIMITS/],
    [{ MODEL_LIMITS: "a/b=32768/32768" }, /MODEL_LIMITS/],
    [{ MODEL_LIMITS: "a/b=512" }, /MODEL_LIMITS/],
    [{ PCP_MCP_URL: "https://pcp.example/mcp" }, /PCP_MCP_TOKEN is not/],
    [{ PCP_MCP_TOKEN: "t" }, /PCP_MCP_URL is not/],
    [pcpAt("http://pcp.example/mcp"), /PCP_MCP_URL is an https/],
    [pcpAt("not an address"), /PCP_MCP_URL/],
    [pcpAt("https://user:pw@pcp.example/mcp"), /PCP_MCP_URL/],
    [pcpAt("https://pcp.example/mcp?key=1"), /PCP_MCP_URL/],
    [pcpAt("https://pcp.example/mcp#x"), /PCP_MCP_URL/],
    [
      { PCP_MCP_URL: "https://pcp.example/mcp", PCP_MCP_TOKEN: "a b" },
      /PCP_MCP_TOKEN/,
    ],
  ])("refuses %o, naming the variable", (change, message) => {
    expect(() => loadConfig({ ...base, ...change })).toThrow(ConfigError)
    expect(() => loadConfig({ ...base, ...change })).toThrow(message)
  })

  it("reads PCP's address and token, or neither", () => {
    expect(loadConfig(base).pcp).toBeUndefined()
    expect(
      loadConfig({ ...base, ...pcpAt("https://pcp.example/mcp") }).pcp,
    ).toEqual({ url: "https://pcp.example/mcp", token: "t" })
  })

  it("never names a value in its errors", () => {
    try {
      loadConfig({
        ...base,
        GATEWAY_API_KEY: "sk-secret",
        DEFAULT_MODEL: "bad model",
      })
    } catch (error) {
      expect(String(error)).not.toContain("sk-secret")
      expect(String(error)).not.toContain("bad model")
    }
  })
})

describe("config with more gateways", () => {
  const env = {
    ...base,
    GATEWAY_NAME: "orq",
    GATEWAY_API_KEY: "sk-orq",
    MODELS: "openai/gpt-5.4-mini, anthropic/claude-sonnet-4-6",
    GATEWAY2_NAME: "featherless",
    GATEWAY2_BASE_URL: "https://api.featherless.ai/v1/",
    GATEWAY2_API_KEY: "sk-fl",
    GATEWAY2_MODELS: "moonshotai/Kimi-K3,deepseek-ai/DeepSeek-V4-Flash",
    DEFAULT_MODEL: "featherless/moonshotai/Kimi-K3",
    PRICES: "openai/gpt-5.4-mini=0.25/2, featherless/moonshotai/Kimi-K3=3/15",
    PROBE_MODELS: "on",
    MODEL_LIMITS:
      "anthropic/claude-sonnet-5-6=1000000/32000, featherless/AskVenice/venice-uncensored=32768",
  }

  it("reads each gateway, its key, its list and the prices", () => {
    const config = loadConfig(env)
    expect(config.gateways).toEqual([
      {
        name: "orq",
        baseUrl: "https://my.orq.ai/v3/router",
        apiKey: "sk-orq",
        models: ["openai/gpt-5.4-mini", "anthropic/claude-sonnet-4-6"],
        discover: true,
      },
      {
        name: "featherless",
        baseUrl: "https://api.featherless.ai/v1",
        apiKey: "sk-fl",
        models: ["moonshotai/Kimi-K3", "deepseek-ai/DeepSeek-V4-Flash"],
        discover: false,
      },
    ])
    expect(config.defaultModel).toBe("featherless/moonshotai/Kimi-K3")
    expect(config.prices).toEqual({
      "openai/gpt-5.4-mini": { input: 0.25, output: 2 },
      "featherless/moonshotai/Kimi-K3": { input: 3, output: 15 },
    })
    expect(config.probeModels).toBe(true)
    expect(config.limits).toEqual({
      "anthropic/claude-sonnet-5-6": { context: 1000000, output: 32000 },
      "featherless/AskVenice/venice-uncensored": { context: 32768 },
    })
  })

  it("routes ids by their first part, the main gateway's bare", () => {
    const ids = new ModelIds(loadConfig(env).gateways)
    expect(ids.toRef("openai/gpt-5.4-mini")).toEqual({
      providerID: "gateway",
      id: "openai/gpt-5.4-mini",
    })
    expect(ids.toRef("featherless/moonshotai/Kimi-K3")).toEqual({
      providerID: "gateway-featherless",
      id: "moonshotai/Kimi-K3",
    })
    expect(
      ids.fromRef({
        providerID: "gateway-featherless",
        id: "moonshotai/Kimi-K3",
      }),
    ).toBe("featherless/moonshotai/Kimi-K3")
    expect(ids.fromRef({ providerID: "gateway", id: "x/y" })).toBe("x/y")
    expect(ids.fromRef({ providerID: "opencode", id: "free" })).toBeNull()
    expect(ids.gatewayOf("gateway-featherless")?.name).toBe("featherless")
  })
})

describe("opencode's settings", () => {
  const model = (
    over: Partial<CatalogueModel> & { id: string },
  ): CatalogueModel => ({
    gateway: "gateway",
    model: over.id,
    providerID: "gateway",
    label: over.id,
    context: 128000,
    output: 8192,
    contextFrom: null,
    tools: null,
    vision: null,
    price: null,
    source: "listed",
    probe: null,
    ...over,
  })
  const settings = opencodeSettings({
    providers: [
      {
        providerID: "gateway",
        name: "orq",
        baseUrl: "http://127.0.0.1:4000/v1",
      },
      {
        providerID: "gateway-featherless",
        name: "featherless",
        baseUrl: "http://127.0.0.1:4000/g/featherless/v1",
      },
    ],
    defaultModel: { providerID: "gateway", id: "openai/gpt-5.4-mini" },
    models: [
      model({ id: "openai/gpt-5.4-mini", price: { input: 0.25, output: 2 } }),
      model({
        id: "featherless/moonshotai/Kimi-K3",
        gateway: "featherless",
        model: "moonshotai/Kimi-K3",
        providerID: "gateway-featherless",
        context: 262144,
        output: 32768,
        contextFrom: "gateway",
        vision: true,
        price: { input: 3, output: 15 },
      }),
    ],
    permissionMode: "edits",
  })

  it("hold no secret: the proxy's address and a placeholder key", () => {
    const text = JSON.stringify(settings)
    expect(text).toContain("http://127.0.0.1:4000/v1")
    expect(text).toContain("placeholder")
    expect(settings.model).toBe("gateway/openai/gpt-5.4-mini")
  })

  it("give each gateway its provider on the proxy, its models priced", () => {
    const providers = settings.providers as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(Object.keys(providers)).toEqual(["gateway", "gateway-featherless"])
    expect(providers["gateway-featherless"].settings.baseURL).toBe(
      "http://127.0.0.1:4000/g/featherless/v1",
    )
    expect(providers["gateway"].discovery).toBeUndefined()
    expect(providers["gateway"].models["openai/gpt-5.4-mini"].cost).toEqual({
      input: 0.25,
      output: 2,
    })
    expect(
      providers["gateway-featherless"].models["moonshotai/Kimi-K3"],
    ).toMatchObject({
      capabilities: { tools: true, input: ["text", "image"] },
      limit: { context: 262144, output: 32768 },
      cost: { input: 3, output: 15 },
    })
  })

  it("allow only the gateway provider", () => {
    expect(settings.policies).toEqual([
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: "gateway*", effect: "allow" },
    ])
  })

  it("always deny the side thread's handoff, and ask by mode", () => {
    for (const mode of ["ask", "edits", "auto"] as const)
      expect(permissionRules(mode).at(-1)).toEqual({
        action: "handoff",
        resource: "*",
        effect: "deny",
      })
    const actions = (mode: "ask" | "edits" | "auto") =>
      permissionRules(mode)
        .filter((r) => r.effect === "ask")
        .map((r) => r.action)
    expect(actions("auto")).toEqual([])
    expect(actions("edits")).toContain("shell")
    expect(actions("edits")).not.toContain("edit")
    expect(actions("ask")).toContain("edit")
  })
})

describe("opencode's settings for the sessions' own tools", () => {
  it("names the proxy as the session server, and asks in ask mode only", () => {
    const url = "http://127.0.0.1:4000/session/mcp"
    const { mcp } = opencodeSettings({
      providers: [],
      defaultModel: { providerID: "gateway", id: "m" },
      models: [],
      permissionMode: "edits",
      sessionToolsUrl: url,
    })
    expect(mcp).toEqual({
      servers: {
        session: { type: "remote", url, oauth: false, codemode: false },
      },
    })
    const asks = (["ask", "edits", "auto"] as const).filter((mode) =>
      permissionRules(mode).some((r) => r.action.startsWith("session_")),
    )
    expect(asks).toEqual(["ask"])
  })
})

describe("opencode's settings for PCP", () => {
  const input = {
    providers: [],
    defaultModel: { providerID: "gateway", id: "m" },
    models: [],
    permissionMode: "edits" as const,
  }

  it("has no MCP server without PCP", () => {
    expect(opencodeSettings(input)).not.toHaveProperty("mcp")
  })

  it("names the proxy as the pcp server, without OAuth or a header", () => {
    const url = "http://127.0.0.1:4000/pcp/mcp"
    expect(opencodeSettings({ ...input, pcpUrl: url }).mcp).toEqual({
      servers: {
        pcp: { type: "remote", url, oauth: false, codemode: false },
      },
    })
  })

  it("asks about no PCP tool in edits and auto: PCP is the gate", () => {
    for (const mode of ["edits", "auto"] as const)
      expect(
        permissionRules(mode).filter((r) => r.action.startsWith("pcp_")),
      ).toEqual([])
  })

  it("asks about all but the reading PCP tools in ask mode", () => {
    // The last rule that matches wins, so the allows come after `pcp_*`.
    expect(
      permissionRules("ask")
        .filter((r) => r.action.startsWith("pcp_"))
        .map((r) => [r.action, r.effect]),
    ).toEqual([
      ["pcp_*", "ask"],
      ["pcp_search", "allow"],
      ["pcp_execute_read", "allow"],
      ["pcp_run_read", "allow"],
    ])
  })
})
