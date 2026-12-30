import { readFileSync } from "node:fs"

import { expect, it } from "vitest"

import { parseItem } from "../core/repos/documents"

/**
 * Run inside a PCP checkout by scripts/check-pcp-definition.sh, never in
 * this repository: docs/pcp-service.yaml read by PCP's own reader of a
 * linked repository's service document (lib/core/repos/documents.ts
 * parseItem, which runs services/definition.ts parseServiceDefinition), as
 * PCP would read it from services/<name>.yaml.
 */
it("PCP reads docs/pcp-service.yaml as a service document", async () => {
  const text = readFileSync(process.env.OCS_SERVICE_YAML!, "utf8")
  const doc = await parseItem({
    ref: { kind: "service", name: "opencode-sessions" },
    files: { "opencode-sessions.yaml": text },
  })
  expect(doc.kind).toBe("service")
  if (doc.kind !== "service") return
  const d = doc.definition
  expect(d.registers).toMatchObject({ kind: "mcp", port: 8080, path: "/mcp" })
  expect(d.files).toMatchObject({ volume: "data" })
  expect(d.env.map((e) => e.name)).toContain("GATEWAY_API_KEY")
  expect(d.env.find((e) => e.pcp === "address")?.name).toBe("PCP_MCP_URL")
  expect(d.env.find((e) => e.pcp === "token")?.name).toBe("PCP_MCP_TOKEN")
})
