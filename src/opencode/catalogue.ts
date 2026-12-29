import { readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { MODEL_ID } from "@kaperkunde/agent-sessions"

import type { Gateway, Limits, Price } from "../config.ts"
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
 * passes. Prices come from PRICES first, else the gateway's record; limits
 * from MODEL_LIMITS first, else the record, else a safe default, the
 * output capped so that a prompt and its answer fit (`limitsOf`).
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
  /** Its context window, as opencode is told it (known or the default). */
  context: number
  /** The longest answer opencode asks of it. */
  output: number
  /** Where the context came from: null when it is the default. */
  contextFrom: "gateway" | "MODEL_LIMITS" | null
  tools: boolean | null
  vision: boolean | null
  price: Price | null
  source: "listed" | "discovered"
  probe: "passed" | "refused" | "inconclusive" | null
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
const PROBE_TIMEOUT_MS = 30_000
const AT_ONCE = 4
/** A probe asks for no more: one tool call with no arguments fits. */
export const PROBE_MAX_TOKENS = 16

/** opencode's limits for a model nobody describes. */
export const DEFAULT_CONTEXT = 128_000
export const DEFAULT_OUTPUT = 8192
/** The least output a model is given, room allowing. */
export const MIN_OUTPUT = 2048
/** Under this context a model is small for agent work: opencode's own prompt takes a good part. */
export const SMALL_CONTEXT = 64_000

/**
 * A model's limits as opencode gets them. The owner's MODEL_LIMITS are
 * taken as given; otherwise the output is the gateway's (or 8192), at most
 * a quarter of the context, so that a prompt and its answer fit, and never
 * below 2048 (half the context, for a tiny one).
 */
export function limitsOf(
  set: Limits | undefined,
  record: { context: number | null; output: number | null },
): { context: number; output: number; from: CatalogueModel["contextFrom"] } {
  const capped = (context: number, wanted: number | null) =>
    Math.max(
      Math.min(wanted ?? DEFAULT_OUTPUT, Math.floor(context / 4)),
      Math.min(MIN_OUTPUT, Math.floor(context / 2)),
    )
  if (set)
    return {
      context: set.context,
      output: set.output ?? capped(set.context, null),
      from: "MODEL_LIMITS",
    }
  const context = record.context ?? DEFAULT_CONTEXT
  return {
    context,
    output: capped(context, record.output),
    from: record.context ? "gateway" : null,
  }
}

type Record_ = {
  id?: unknown
  name?: unknown
  context_length?: unknown
  max_completion_tokens?: unknown
  max_output_tokens?: unknown
  top_provider?: { max_completion_tokens?: unknown }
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

const positive = (v: unknown): number | null =>
  typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null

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
    output: positive(
      record?.max_completion_tokens ??
        record?.max_output_tokens ??
        (isObject(record?.top_provider)
          ? record.top_provider.max_completion_tokens
          : undefined),
    ),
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

/** At most AT_ONCE of a kind of work at once, across every gateway. */
function limiter() {
  let running = 0
  const waiting: (() => void)[] = []
  return async <T>(work: () => Promise<T>): Promise<T> => {
    while (running >= AT_ONCE) await new Promise<void>((r) => waiting.push(r))
    running++
    try {
      return await work()
    } finally {
      running--
      waiting.shift()?.()
    }
  }
}

/**
 * What probes found, for the container's life: in memory, and in a file
 * in the container's own temporary folder (not the data volume), so a
 * restart of the service in the same container probes nothing again. Only
 * a pass or a clear failure is kept; a refusal, a timeout or a gateway
 * error is asked again next time.
 */
export class ProbeCache {
  readonly #file: string | null
  readonly #entries = new Map<string, "passed" | "failed">()

  constructor(file: string | null = join(tmpdir(), "ocs-probe-cache.json")) {
    this.#file = file
    if (!file) return
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as unknown
      if (isObject(saved))
        for (const [key, value] of Object.entries(saved))
          if (value === "passed" || value === "failed")
            this.#entries.set(key, value)
    } catch {
      // None yet.
    }
  }

  static key(gateway: Gateway, model: string): string {
    return `${gateway.baseUrl}\n${model}`
  }

  get(key: string) {
    return this.#entries.get(key)
  }

  set(key: string, value: "passed" | "failed") {
    this.#entries.set(key, value)
    if (!this.#file) return
    try {
      writeFileSync(
        this.#file,
        JSON.stringify(Object.fromEntries(this.#entries)),
        { mode: 0o600 },
      )
    } catch {
      // Kept in memory only.
    }
  }
}

const REFUSAL_WORDS: Record<number, string> = {
  401: "refused its key (401)",
  402: "is out of credit (402)",
  403: "refused its key (403)",
  429: "answered 429 (a rate limit or budget)",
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
  limits?: Record<string, Limits>
  proxy: Pick<EgressProxy, "call">
  logger: Logger
  probeCache?: ProbeCache
}): Promise<Catalogue> {
  const ids = new ModelIds(input.gateways)
  const notes: string[] = []
  const models: CatalogueModel[] = []
  const fallback = ids.route(input.defaultModel)
  const probes = limiter()
  const cache = input.probeCache ?? new ProbeCache()
  /** Gateways that refused a probe: the rest of theirs go untried. */
  const refused = new Map<string, number>()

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
        let probe: CatalogueModel["probe"] = null
        if (input.probe) {
          const key = ProbeCache.key(gateway, model)
          let result = cache.get(key) ?? null
          if (!result && !refused.has(gateway.name)) {
            // Asked again under the limit: a refusal may have come since.
            const found = await probes(() =>
              refused.has(gateway.name)
                ? Promise.resolve({ refused: refused.get(gateway.name)! })
                : probeModel(input.proxy, gateway.name, model),
            )
            if (found === "passed" || found === "failed") {
              cache.set(key, found)
              result = found
            } else if (found === "inconclusive") probe = "inconclusive"
            else if (!refused.has(gateway.name)) {
              refused.set(gateway.name, found.refused)
              notes.push(
                `${gateway.name} ${REFUSAL_WORDS[found.refused] ?? `answered ${found.refused}`} when its models were tried: they are listed untried.`,
              )
            }
          }
          if (!result && !probe && refused.has(gateway.name)) probe = "refused"
          if (result === "passed") probe = "passed"
          if (result === "failed") {
            if (id !== input.defaultModel) {
              notes.push(
                `${id}: left out, it did not call a tool when tried (PROBE_MODELS).`,
              )
              return
            }
            notes.push(
              `${id} (DEFAULT_MODEL) did not call a tool when tried, and is offered all the same: new sessions use it.`,
            )
          }
        }
        if (probe !== "passed" && info.tools === false) {
          if (id !== input.defaultModel) {
            notes.push(
              input.probe
                ? `${id}: left out, ${gateway.name} does not mark it for tool use and it could not be tried.`
                : `${id}: left out, ${gateway.name} does not mark it for tool use (PROBE_MODELS=on tries it).`,
            )
            return
          }
          notes.push(
            `${id} (DEFAULT_MODEL): ${gateway.name} does not mark it for tool use; it is offered all the same.`,
          )
        }
        const limits = limitsOf(input.limits?.[id], info)
        models.push({
          id,
          gateway: gateway.name,
          model,
          providerID: providerOf(gateway, index),
          label: info.label ?? model,
          context: limits.context,
          output: limits.output,
          contextFrom: limits.from,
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
  const small = models.filter((m) => m.contextFrom && m.context < SMALL_CONTEXT)
  if (small.length)
    notes.unshift(
      `Small context for agent work (under 64k tokens; opencode's own prompt takes a good part of it): ${small.map((m) => `${m.id} (${m.context.toLocaleString("en-US")})`).join(", ")}.`,
    )
  const untried = models.filter((m) => m.probe === "inconclusive")
  if (untried.length)
    notes.push(
      `Listed untried (no clear answer to the tool-call try, such as a model still loading): ${untried.map((m) => m.id).join(", ")}.`,
    )
  const guessed = models.filter((m) => !m.contextFrom)
  if (guessed.length)
    notes.push(
      `No context known for ${guessed.map((m) => m.id).join(", ")}: opencode assumes ${DEFAULT_CONTEXT.toLocaleString("en-US")} tokens (MODEL_LIMITS sets it).`,
    )
  for (const note of notes) input.logger.info("catalogue", { note })
  input.logger.info("catalogue_ready", { models: models.length })
  return { models, notes }
}

/**
 * One tiny tool call (at most PROBE_MAX_TOKENS out): does the model route,
 * and call the tool? A refusal (401, 402, 403, 429) is the gateway's, not
 * the model's; a timeout, a gateway error or an answer cut short at the
 * token limit tells nothing.
 */
export async function probeModel(
  proxy: Pick<EgressProxy, "call">,
  gateway: string,
  model: string,
): Promise<"passed" | "failed" | "inconclusive" | { refused: number }> {
  try {
    const { status, json } = await proxy.call(
      gateway,
      "POST",
      "/chat/completions",
      {
        timeoutMs: PROBE_TIMEOUT_MS,
        maxBytes: 64 * 1024,
        body: {
          model,
          messages: [{ role: "user", content: "Call the ping tool." }],
          tools: [
            {
              type: "function",
              function: {
                name: "ping",
                parameters: { type: "object", properties: {} },
              },
            },
          ],
          max_tokens: PROBE_MAX_TOKENS,
          stream: false,
        },
      },
    )
    if ([401, 402, 403, 429].includes(status)) return { refused: status }
    if (status >= 500 || status === 408) return "inconclusive"
    if (status !== 200) return "failed"
    const choice = (
      json as {
        choices?: {
          finish_reason?: string
          message?: { tool_calls?: unknown[] }
        }[]
      }
    )?.choices?.[0]
    if ((choice?.message?.tool_calls?.length ?? 0) > 0) return "passed"
    return choice?.finish_reason === "length" ? "inconclusive" : "failed"
  } catch {
    return "inconclusive"
  }
}
