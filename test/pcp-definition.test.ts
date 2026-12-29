import { execFileSync } from "node:child_process"
import { resolve } from "node:path"

import { describe, expect, it } from "vitest"

/**
 * docs/pcp-service.yaml through PCP's own parser, when a PCP checkout is
 * at hand (PCP_CHECKOUT: dependencies installed, `pnpm db:generate` run).
 * CI's pcp-definition job checks out kaperkunde/pcp and runs the same
 * script; test/definition.test.ts checks the document against this
 * service's own configuration on every run.
 */
describe.skipIf(!process.env.PCP_CHECKOUT)("PCP's service parser", () => {
  it("reads docs/pcp-service.yaml", () => {
    const out = execFileSync(
      resolve(import.meta.dirname, "../scripts/check-pcp-definition.sh"),
      [process.env.PCP_CHECKOUT!],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    )
    expect(out).toMatch(/1 passed/)
  }, 120_000)
})
