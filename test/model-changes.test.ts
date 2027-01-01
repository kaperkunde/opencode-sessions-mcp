import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { beforeEach, describe, expect, it } from "vitest"

import type { Gateway } from "../src/config.ts"
import { createLogger } from "../src/log.ts"
import { ModelChanges } from "../src/model-changes.ts"
import {
  buildCatalogue,
  type CatalogueModel,
} from "../src/opencode/catalogue.ts"
import type { OcModel } from "../src/opencode/client.ts"

/**
 * The changes over the variables' catalogue, without opencode: what is kept,
 * which wins, and what a change that fails leaves. test/live/models.test.ts
 * runs them against the real one.
 */

const GATEWAYS: Gateway[] = [
  { name: "orq", baseUrl: "http://x/v1", models: ["a/one"], discover: false },
]
/** A gateway that lists nothing, and whose every model calls the tool. */
const proxy = {
  call: async (_: string, method: string) =>
    method === "GET"
      ? { status: 404, json: null }
      : {
          status: 200,
          json: { choices: [{ message: { tool_calls: [{}] } }] },
        },
}

let stateDir: string
let config: { models: CatalogueModel[]; defaultModel: string }
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "ocs-changes-"))
})

async function changesWith(
  limits: Record<string, { context: number }> = {},
  takes = true,
) {
  const input = {
    gateways: GATEWAYS,
    defaultModel: "a/main",
    prices: {},
    limits,
    proxy,
    logger: createLogger(() => {}),
  }
  const catalogue = await buildCatalogue({ ...input, probe: false })
  const changes = new ModelChanges({
    ...input,
    catalogue,
    stateDir,
    liveTimeoutMs: 50,
  })
  config = { models: changes.configured, defaultModel: changes.defaultModel }
  const start = config
  const shown = () => (takes ? config : start)
  changes.connect({
    write: async (models, defaultModel) => {
      config = { models, defaultModel }
    },
    client: {
      models: async () =>
        shown().models.map((m): OcModel => ({
          id: m.model,
          providerID: m.providerID,
          name: m.label,
          enabled: true,
          limit: { context: m.context, output: m.output },
        })),
      defaultModel: async () => ({
        id: shown().defaultModel,
        providerID: "gateway",
        name: "",
        enabled: true,
      }),
    },
  })
  return changes
}

const ids = (changes: ModelChanges) => changes.models.map((m) => m.id)
const TWO = { gateway: "orq", model: "a/two" }

describe("changes to the models", () => {
  it("win over the variables, which fill in what they leave out", async () => {
    let changes = await changesWith()
    await changes.add(TWO)
    await changes.add(
      { gateway: "orq", model: "a/one" },
      { limits: { context: 50_000 } },
    )
    changes = await changesWith({
      "a/one": { context: 90_000 },
      "a/two": { context: 90_000 },
    })
    const context = (id: string) =>
      changes.models.find((m) => m.id === id)!.context
    expect(context("a/one")).toBe(50_000)
    expect(context("a/two")).toBe(90_000)
    await changes.add({ gateway: "orq", model: "a/one" })
    expect(context("a/one")).toBe(90_000)
  })

  it("are made one after another", async () => {
    const changes = await changesWith()
    await Promise.all([
      changes.add(TWO),
      changes.setDefault("a/two"),
      changes.remove("a/main"),
      changes.add({ gateway: "orq", model: "a/three" }),
    ])
    expect(ids(changes)).toEqual(["a/one", "a/three", "a/two"])
    expect(changes.defaultModel).toBe("a/two")
    expect(config.models.map((m) => m.id).sort()).toEqual(ids(changes))
  })

  it("leave everything as it was when opencode does not take one", async () => {
    const changes = await changesWith({}, false)
    await expect(changes.add(TWO)).rejects.toThrow("as they were")
    expect(ids(changes)).toEqual(["a/main", "a/one"])
    expect(config.models.map((m) => m.id).sort()).toEqual(ids(changes))
    expect(() => readFileSync(join(stateDir, "models.json"))).toThrow()
  })

  it("leave the variables alone when their file is damaged", async () => {
    writeFileSync(join(stateDir, "models.json"), '{"added":[{}]}')
    expect(ids(await changesWith())).toEqual(["a/main", "a/one"])
  })
})
