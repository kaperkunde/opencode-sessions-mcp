import { describe, expect, it } from "vitest"

import { ConfigError, loadConfig } from "../src/config.ts"
import { opencodeSettings, permissionRules } from "../src/opencode/settings.ts"

const base = {
  GATEWAY_BASE_URL: "https://my.orq.ai/v3/router",
  DEFAULT_MODEL: "openai/gpt-5.4-mini",
  MCP_AUTH_TOKEN: "x".repeat(32),
}

describe("config", () => {
  it("reads the gateway, the model and the defaults", () => {
    const config = loadConfig(base)
    expect(config).toMatchObject({
      gatewayBaseUrl: "https://my.orq.ai/v3/router",
      defaultModel: "openai/gpt-5.4-mini",
      permissionMode: "edits",
      discoverModels: true,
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
  ])("refuses %o, naming the variable", (change, message) => {
    expect(() => loadConfig({ ...base, ...change })).toThrow(ConfigError)
    expect(() => loadConfig({ ...base, ...change })).toThrow(message)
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

describe("opencode's settings", () => {
  const settings = opencodeSettings({
    proxyBaseUrl: "http://127.0.0.1:4000/v1",
    defaultModel: "openai/gpt-5.4-mini",
    extraModels: ["anthropic/claude-sonnet-5-6"],
    discoverModels: true,
    permissionMode: "edits",
  })

  it("hold no secret: the proxy's address and a placeholder key", () => {
    const text = JSON.stringify(settings)
    expect(text).toContain("http://127.0.0.1:4000/v1")
    expect(text).toContain("placeholder")
    expect(settings.model).toBe("gateway/openai/gpt-5.4-mini")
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
