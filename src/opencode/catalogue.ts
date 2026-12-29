import { MODEL_ID } from "@kaperkunde/agent-sessions"

import type { Gateway, Price } from "../config.ts"
import type { Logger } from "../log.ts"
import { ModelIds, providerOf } from "../models.ts"
import type { EgressProxy } from "./proxy.ts"

/**
 * The models sessions may use, worked out by this server at start (not by
 * opencode's own discovery, so that what is listed is what was checked):
 *
 * - every model a gateway's list names (MODELS, GATEWAYn_MODELS) and the
 *   default, whatever the gateway's /models says: some gateways list only
 *   part of what they route (ORQ lists the models shared with the key's
 *   project, not every model it routes);
 * - with discovery on, what the gateway's /models adds: where it marks
 *   tool use (Featherless's `features.tool_use`), only the models marked;
 * - each model's record where the gateway serves one (`GET /models/<id>`,
 *   Featherless): its context, tool use, image input and price;
 * - with PROBE_MODELS on, each model tried with one small tool call, and
 *   left out if it does not call the tool.
 *
 * A model a gateway marks as not for tools is left out unless a probe
 * passes. Prices come from PRICES first, else the gateway's record.
 */

export type CatalogueModel = {
  /** As callers name it (the main gateway's bare, another's `<name>/…`). */
  id: string
  gateway: string
  /** As the gateway names it. */
  model: string
  /** opencode's provider for it. */
  providerID: string
  label: string
  context: number | null
  tools: boolean | null
  vision: boolean | null
  price: Price | null
  source: "listed" | "discovered"
  probe: "passed" | null
}

export type Catalogue = {
  models: CatalogueModel[]
  /** What was left out, and why, in a line each. */
  notes: string[]
}

/** At most this many models a gateway's /models adds. */
export const MAX_DISCOVERED = 200
const RECORD_TIMEOUT_MS = 10_000
const LIST_TIMEOUT_MS = 20_000
const PROBE_TIMEOUT_MS = 45_000
const AT_ONCE = 4

type Record_ = {
  id?: unknown
  name?: unknown
  context_length?: unknown
  features?: { tool_use?: unknown; image_input?: unknown }
  input_modalities?: unknown
  pricing?: {
    input?: unknown
    output?: unknown
    prompt?: unknown
    completion?: unknown
  }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

function priceOf(record: Record_ | undefined): Price | null {
  const p = record?.pricing
  if (!isObject(p)) return null
  // Per million tokens (Featherless's input/output), else per token
  // (OpenRouter's prompt/completion, as strings).
  if (typeof p.input === "number" && typeof p.output === "number")
    return p.input > 0 || p.output > 0
      ? { input: p.input, output: p.output }
      : null
  const input = Number(p.prompt)
  const output = Number(p.completion)
  if (Number.isFinite(input) && Number.isFinite(output) && input + output > 0)
    return {
      input: Math.round(input * 1e6 * 1e4) / 1e4,
      output: Math.round(output * 1e6 * 1e4) / 1e4,
    }
  return null
}

function infoOf(record: Record_ | undefined) {
  const features = isObject(record?.features) ? record.features : undefined
  const modalities = Array.isArray(record?.input_modalities)
    ? record.input_modalities
    : undefined
  return {
    label:
      typeof record?.name === "string" && record.name.length <= 120
        ? record.name
        : null,
    context:
      typeof record?.context_length === "number" && record.context_length > 0
        ? record.context_length
        : null,
    tools: features ? features.tool_use === true : null,
    vision:
      features?.image_input === true || modalities?.includes("image")
        ? true
        : features || modalities
          ? false
          : null,
    price: priceOf(record),
  }
}

/** Runs `work` over `items`, a few at once. */
async function eachLimited<T>(
  items: T[],
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(AT_ONCE, items.length) }, async () => {
      while (next < items.length) await work(items[next++]!)
    }),
  )
}

export async function buildCatalogue(input: {
  gateways: Gateway[]
  defaultModel: string
  prices: Record<string, Price>
  probe: boolean
  proxy: Pick<EgressProxy, "call">
  logger: Logger
}): Promise<Catalogue> {
  const ids = new ModelIds(input.gateways)
  const notes: string[] = []
  const models: CatalogueModel[] = []
  const fallback = ids.route(input.defaultModel)

  await Promise.all(
    input.gateways.map(async (gateway, index) => {
      const callerId = (model: string) =>
        index === 0 ? model : `${gateway.name}/${model}`
      const listed = [...gateway.models]
      if (fallback.index === index && !listed.includes(fallback.model))
        listed.unshift(fallback.model)
      const candidates = new Map<
        string,
        { source: "listed" | "discovered"; record?: Record_ }
      >()
      for (const model of listed) candidates.set(model, { source: "listed" })

      if (gateway.discover) {
        try {
          const { status, json } = await input.proxy.call(
            gateway.name,
            "GET",
            "/models",
            { timeoutMs: LIST_TIMEOUT_MS, maxBytes: 4 * 1024 * 1024 },
          )
          const data =
            status === 200 && isObject(json) && Array.isArray(json.data)
              ? (json.data as Record_[]).filter(isObject)
              : null
          if (!data)
            notes.push(
              `${gateway.name}: its model list could not be read (${status}); only the models named in its list are offered.`,
            )
          else {
            const marked = data.some((m) => isObject(m.features))
            let added = 0
            for (const record of data) {
              if (typeof record.id !== "string" || !MODEL_ID.test(record.id))
                continue
              if (marked && (record as Record_).features?.tool_use !== true)
                continue
              if (candidates.has(record.id)) {
                candidates.get(record.id)!.record = record
                continue
              }
              if (added >= MAX_DISCOVERED) break
              candidates.set(record.id, { source: "discovered", record })
              added++
            }
          }
        } catch {
          notes.push(
            `${gateway.name}: its model list did not answer; only the models named in its list are offered.`,
          )
        }
      }

      // The listed models' own records, where the gateway has them.
      await eachLimited(listed, async (model) => {
        const candidate = candidates.get(model)!
        if (candidate.record) return
        try {
          const { status, json } = await input.proxy.call(
            gateway.name,
            "GET",
            `/models/${model}`,
            { timeoutMs: RECORD_TIMEOUT_MS, maxBytes: 256 * 1024 },
          )
          if (status === 200 && isObject(json) && json.id === model)
            candidate.record = json as Record_
        } catch {
          // No record: the model is offered as its list names it.
        }
      })

      await eachLimited([...candidates.entries()], async ([model, c]) => {
        const id = callerId(model)
        const info = infoOf(c.record)
        let probe: "passed" | null = null
        if (input.probe) {
          const passed = await probeModel(input.proxy, gateway.name, model)
          if (!passed) {
            if (id !== input.defaultModel) {
              notes.push(
                `${id}: left out, it did not call a tool when tried (PROBE_MODELS).`,
              )
              return
            }
            notes.push(
              `${id} (DEFAULT_MODEL) did not call a tool when tried, and is offered all the same: new sessions use it.`,
            )
          } else probe = "passed"
        } else if (info.tools === false) {
          if (id !== input.defaultModel) {
            notes.push(
              `${id}: left out, ${gateway.name} does not mark it for tool use (PROBE_MODELS=on tries it).`,
            )
            return
          }
          notes.push(
            `${id} (DEFAULT_MODEL): ${gateway.name} does not mark it for tool use; it is offered all the same.`,
          )
        }
        models.push({
          id,
          gateway: gateway.name,
          model,
          providerID: providerOf(gateway, index),
          label: info.label ?? model,
          context: info.context,
          tools: probe === "passed" ? true : info.tools,
          vision: info.vision,
          price: input.prices[id] ?? info.price,
          source: c.source,
          probe,
        })
      })
    }),
  )

  const order = (m: CatalogueModel) =>
    `${input.gateways.findIndex((g) => g.name === m.gateway)}:${m.source === "listed" ? 0 : 1}:${m.id}`
  models.sort((a, b) => order(a).localeCompare(order(b)))
  for (const note of notes) input.logger.info("catalogue", { note })
  input.logger.info("catalogue_ready", { models: models.length })
  return { models, notes }
}

/** One small tool call: does the model route, and call the tool? */
export async function probeModel(
  proxy: Pick<EgressProxy, "call">,
  gateway: string,
  model: string,
): Promise<boolean> {
  try {
    const { status, json } = await proxy.call(
      gateway,
      "POST",
      "/chat/completions",
      {
        timeoutMs: PROBE_TIMEOUT_MS,
        body: {
          model,
          messages: [
            { role: "user", content: "Call the ping tool, with no arguments." },
          ],
          tools: [
            {
              type: "function",
              function: {
                name: "ping",
                description: "Answers pong.",
                parameters: { type: "object", properties: {} },
              },
            },
          ],
          max_tokens: 256,
          stream: false,
        },
      },
    )
    const message = (
      json as { choices?: { message?: { tool_calls?: unknown[] } }[] }
    )?.choices?.[0]?.message
    return status === 200 && (message?.tool_calls?.length ?? 0) > 0
  } catch {
    return false
  }
}
