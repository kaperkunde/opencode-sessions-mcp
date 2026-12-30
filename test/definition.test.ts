import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { MORE_GATEWAYS, loadConfig } from "../src/config.ts"

/**
 * docs/pcp-service.yaml is the PCP service definition (pcp_format 9), and
 * the Dockerfile builds what it runs. Both are checked against what the
 * code reads and serves, so they do not drift apart.
 */

const ROOT = join(import.meta.dirname, "..")
const read = (...path: string[]) => readFileSync(join(ROOT, ...path), "utf8")
const yaml = read("docs", "pcp-service.yaml")
const config = read("src", "config.ts")
const dockerfile = read("Dockerfile")
const pins = read("scripts", "opencode.env")
const defaults = loadConfig({
  MCP_AUTH: "off",
  GATEWAY_BASE_URL: "http://127.0.0.1:1/v1",
  DEFAULT_MODEL: "m",
})

describe("the PCP service definition", () => {
  it("names only variables the service reads", () => {
    const names = [...yaml.matchAll(/^ {2}- name: ([A-Z_]+)$/gm)].map(
      (m) => m[1],
    )
    for (const name of [
      "GATEWAY_BASE_URL",
      "GATEWAY_API_KEY",
      "DEFAULT_MODEL",
      "MCP_AUTH_TOKEN",
    ])
      expect(names).toContain(name)
    for (const name of names) {
      // GATEWAY2_NAME and the rest are read as `${prefix}_NAME`.
      const more = /^GATEWAY([2-9])_([A-Z_]+)$/.exec(name ?? "")
      if (more) {
        expect(Number(more[1]), name).toBeLessThanOrEqual(MORE_GATEWAYS + 1)
        expect(config, name).toContain(`"${more[2]!}"`)
      } else expect(config, name).toContain(`"${name}"`)
    }
  })

  it("leaves PCP's address and token to PCP", () => {
    const entry = (name: string) =>
      new RegExp(`^  - name: ${name}\\n((?: {4}.*\\n)+)`, "m").exec(yaml)![1]!
    for (const [name, use] of [
      ["PCP_MCP_URL", "address"],
      ["PCP_MCP_TOKEN", "token"],
    ] as const) {
      expect(entry(name)).toContain(`    pcp: ${use}\n`)
      // PCP refuses a marked variable that is any of these.
      expect(entry(name)).not.toMatch(/^ {4}(plain|required|value|generated):/m)
    }
    // The first format that has the marks.
    expect(yaml).toMatch(/^pcp_format: 9$/m)
  })

  it("never passes opencode a password: opencode makes its own", () => {
    expect(yaml).not.toContain("OPENCODE_PASSWORD")
  })

  it("matches the default port, the MCP path, the health path and the volume", () => {
    expect(yaml).toContain(`- container: ${defaults.port}`)
    expect(yaml).toMatch(
      new RegExp(
        `registers:\\n  kind: mcp\\n  port: ${defaults.port}\\n  path: ${defaults.path}\\n`,
      ),
    )
    expect(yaml).toMatch(
      /health:\n {2}kind: http\n {2}port: 8080\n {2}path: \/health\n/,
    )
    expect(yaml).toContain(`path: ${defaults.dataDir}\n`)
    expect(dockerfile).toContain(`VOLUME ["${defaults.dataDir}"]`)
  })

  it("is built from the opencode the tests pin", () => {
    const pin = (name: string) =>
      new RegExp(`^${name}=(.+)$`, "m").exec(pins)![1]
    expect(dockerfile).toContain(
      `ARG OPENCODE_VERSION=${pin("OPENCODE_VERSION")}\n`,
    )
    expect(dockerfile).toContain(
      `ARG OPENCODE_SHA256_X64_MUSL=${pin("OPENCODE_SHA256_LINUX_X64_MUSL")}\n`,
    )
    expect(dockerfile).toContain(
      `ARG OPENCODE_SHA256_ARM64_MUSL=${pin("OPENCODE_SHA256_LINUX_ARM64_MUSL")}\n`,
    )
  })
})
