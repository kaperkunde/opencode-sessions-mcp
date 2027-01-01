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
 * passes. A 429 (a rate limit, a model still loading) is tried again a few
 * times, within a bound, so the start is not held up; a model left out for
 * want of an answer is `pending`, and `retry` tries it again later. Prices come from PRICES first, else the gateway's record; limits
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
  /** What is worth saying of them, and of what was left out, a line each. */
  readonly notes: string[]
  /** Of those, what was found at start: left out, and why. */
  found: string[]
  /**
   * Left out because they could not be tried. opencode's config has them all
   * the same, so one that passes later only has to move into `models`.
   */
  pending: CatalogueModel[]
  /** Tries the pending ones again, over hours; resolves when done with them. */
  retry(): Promise<void>
}

/** At most this many models a gateway's /models adds. */
export const MAX_DISCOVERED = 200
const RECORD_TIMEOUT_MS = 10_000
const LIST_TIMEOUT_MS = 20_000
const PROBE_TIMEOUT_MS = 30_000
const AT_ONCE = 4
/** Probes at once on one gateway: each may have its own concurrency limit. */
const PROBES_PER_GATEWAY = 2
/** Waits before a probe answered 429 is made again at start. */
const RETRY_DELAYS_MS = [1_000, 3_000]
/** A Retry-After longer than this is left to the background. */
const MAX_RETRY_WAIT_MS = 5_000
/** After this many models still 429, a gateway's rest are not tried. */
const LIMITED_MODELS = 3
/** No probe is made again at start after this long. */
const RETRY_WINDOW_MS = 15_000
/** When the pending models are tried again, each after the one before. */
export const LATER_DELAYS_MS = [1, 2, 5, 10, 30, 60, 60, 60].map(
  (minutes) => minutes * 60_000,
)

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms).unref())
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

/** What a gateway says of a model in its record; null where it says nothing. */
export type ModelInfo = ReturnType<typeof infoOf>

/** A model as sessions get it, from what is known and what the owner set. */
export function modelOf(
  input: Pick<
    CatalogueModel,
    "id" | "gateway" | "model" | "providerID" | "source" | "probe"
  > & { info: ModelInfo; limits?: Limits; price?: Price },
): CatalogueModel {
  const { info, limits: set, price, ...rest } = input
  const limits = limitsOf(set, info)
  return {
    ...rest,
    label: info.label ?? input.model,
    context: limits.context,
    output: limits.output,
    contextFrom: limits.from,
    tools: input.probe === "passed" ? true : info.tools,
    vision: info.vision,
    price: price ?? info.price,
  }
}

/** The order models are listed in: by gateway, the named ones first. */
export function byGateway(gateways: Gateway[]) {
  const order = (m: CatalogueModel) =>
    `${gateways.findIndex((g) => g.name === m.gateway)}:${m.source === "listed" ? 0 : 1}:${m.id}`
  return (a: CatalogueModel, b: CatalogueModel) =>
    order(a).localeCompare(order(b))
}

/** What is worth saying of these models, around what was found at start. */
export function notesOn(models: CatalogueModel[], found: string[]): string[] {
  const notes = [...found]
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
  return notes
}

/** A model's own record, where the gateway serves one. */
async function recordOf(
  proxy: Pick<EgressProxy, "call">,
  gateway: string,
  model: string,
): Promise<Record_ | undefined> {
  try {
    const { status, json } = await proxy.call(
      gateway,
      "GET",
      `/models/${model}`,
      { timeoutMs: RECORD_TIMEOUT_MS, maxBytes: 256 * 1024 },
    )
    if (status === 200 && isObject(json) && json.id === model)
      return json as Record_
  } catch {
    // No record: what its list says has to do.
  }
  return undefined
}

/** A gateway's /models: its records, or the status it answered instead. */
async function listOf(
  proxy: Pick<EgressProxy, "call">,
  gateway: string,
): Promise<{ status: number; data: Record_[] | null }> {
  const { status, json } = await proxy.call(gateway, "GET", "/models", {
    timeoutMs: LIST_TIMEOUT_MS,
    maxBytes: 4 * 1024 * 1024,
  })
  return {
    status,
    data:
      status === 200 && isObject(json) && Array.isArray(json.data)
        ? (json.data as Record_[]).filter(isObject)
        : null,
  }
}

/** At most `atOnce` of a kind of work at once. */
function limiter(atOnce: number) {
  let running = 0
  const waiting: (() => void)[] = []
  return async <T>(work: () => Promise<T>): Promise<T> => {
    while (running >= atOnce) await new Promise<void>((r) => waiting.push(r))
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
  /** Waits, replaced in tests. */
  wait?: (ms: number) => Promise<void>
}): Promise<Catalogue> {
  const ids = new ModelIds(input.gateways)
  const notes: string[] = []
  const models: CatalogueModel[] = []
  const fallback = ids.route(input.defaultModel)
  const wait = input.wait ?? sleep
  const limiters = new Map(
    input.gateways.map((g) => [g.name, limiter(PROBES_PER_GATEWAY)]),
  )
  const started = Date.now()
  const pending: CatalogueModel[] = []
  /** Models a gateway still answered 429 for, after their retries. */
  const limited = new Map<string, number>()
  const cache = input.probeCache ?? new ProbeCache()
  /** Gateways that refused their key or credit: the rest go untried. */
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
          const { status, data } = await listOf(input.proxy, gateway.name)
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
        candidate.record ??= await recordOf(input.proxy, gateway.name, model)
      })

      /** A probe, made again after a 429 while the start allows it. */
      const tried = async (model: string) => {
        for (let attempt = 0; ; attempt++) {
          // Asked again under the limit: a refusal may have come since.
          const found = await limiters.get(gateway.name)!(
            async (): ReturnType<typeof probeModel> => {
              const status = refused.get(gateway.name)
              return status !== undefined
                ? { refused: status }
                : probeModel(input.proxy, gateway.name, model)
            },
          )
          if (
            typeof found !== "object" ||
            found.refused !== 429 ||
            refused.has(gateway.name)
          )
            return found
          const delay = RETRY_DELAYS_MS[attempt]
          const ms = Math.max(delay ?? 0, (found.retryAfter ?? 0) * 1000)
          if (
            delay === undefined ||
            ms > MAX_RETRY_WAIT_MS ||
            Date.now() - started + ms > RETRY_WINDOW_MS
          )
            return found
          await wait(ms)
        }
      }

      await eachLimited([...candidates.entries()], async ([model, c]) => {
        const id = callerId(model)
        const info = infoOf(c.record)
        let probe: CatalogueModel["probe"] = null
        if (input.probe) {
          const key = ProbeCache.key(gateway, model)
          let result = cache.get(key) ?? null
          if (!result && !refused.has(gateway.name)) {
            const found = await tried(model)
            if (found === "passed" || found === "failed") {
              limited.delete(gateway.name)
              cache.set(key, found)
              result = found
            } else if (found === "inconclusive") probe = "inconclusive"
            else {
              probe = "refused"
              // A 429 may be one model's alone: the others are still tried,
              // until several in a row have answered so.
              const count = (limited.get(gateway.name) ?? 0) + 1
              if (found.refused === 429) limited.set(gateway.name, count)
              if (found.refused !== 429 || count >= LIMITED_MODELS)
                refused.set(gateway.name, found.refused)
              const note = `${gateway.name} ${REFUSAL_WORDS[found.refused] ?? `answered ${found.refused}`} when its models were tried: they are listed untried.`
              if (!notes.includes(note)) notes.push(note)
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
        const untried = probe === "refused" || probe === "inconclusive"
        let into = models
        if (probe !== "passed" && info.tools === false) {
          if (id !== input.defaultModel) {
            notes.push(
              !input.probe
                ? `${id}: left out, ${gateway.name} does not mark it for tool use (PROBE_MODELS=on tries it).`
                : `${id}: left out for now, ${gateway.name} does not mark it for tool use and it could not be tried; it is tried again later.`,
            )
            if (!untried) return
            into = pending
          } else
            notes.push(
              `${id} (DEFAULT_MODEL): ${gateway.name} does not mark it for tool use; it is offered all the same.`,
            )
        }
        into.push(
          modelOf({
            id,
            gateway: gateway.name,
            model,
            providerID: providerOf(gateway, index),
            source: c.source,
            probe,
            info,
            limits: input.limits?.[id],
            price: input.prices[id],
          }),
        )
      })
    }),
  )

  const order = byGateway(input.gateways)
  models.sort(order)
  for (const note of notesOn(models, notes))
    input.logger.info("catalogue", { note })
  input.logger.info("catalogue_ready", { models: models.length })
  /** A model that passed, or did not, is no longer pending. */
  async function again(model: CatalogueModel): Promise<void> {
    const gateway = input.gateways.find((g) => g.name === model.gateway)!
    const found = await probeModel(input.proxy, gateway.name, model.model)
    if (found !== "passed" && found !== "failed") return
    cache.set(ProbeCache.key(gateway, model.model), found)
    pending.splice(pending.indexOf(model), 1)
    const left = notes.findIndex((n) =>
      n.startsWith(`${model.id}: left out for now`),
    )
    if (found === "failed") {
      notes[left] =
        `${model.id}: left out, it did not call a tool when tried (PROBE_MODELS).`
    } else {
      notes.splice(left, 1)
      models.push({ ...model, tools: true, probe: "passed" })
      models.sort(order)
    }
    input.logger.info("catalogue_tried_later", {
      model: model.id,
      result: found,
    })
  }

  async function retry(): Promise<void> {
    for (const delay of LATER_DELAYS_MS) {
      if (!pending.length) return
      await wait(delay)
      // One at a time: nothing waits for these.
      for (const model of [...pending]) await again(model)
    }
    for (const [i, note] of notes.entries())
      notes[i] = note.replace(
        "it is tried again later.",
        "it is tried again when the service restarts.",
      )
  }

  return {
    models,
    get notes() {
      return notesOn(models, notes)
    },
    found: notes,
    pending,
    retry,
  }
}

type Tried =
  | "passed"
  | "failed"
  | "inconclusive"
  | { refused: number; retryAfter?: number | null }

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
): Promise<Tried> {
  return (await tryModel(proxy, gateway, model)).tried
}

/** The probe, with the status the gateway answered (null: no answer). */
async function tryModel(
  proxy: Pick<EgressProxy, "call">,
  gateway: string,
  model: string,
): Promise<{ tried: Tried; status: number | null }> {
  try {
    const { status, json, retryAfter } = await proxy.call(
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
    if ([401, 402, 403, 429].includes(status))
      return { tried: { refused: status, retryAfter }, status }
    if (status >= 500 || status === 408)
      return { tried: "inconclusive", status }
    if (status !== 200) return { tried: "failed", status }
    const choice = (
      json as {
        choices?: {
          finish_reason?: string
          message?: { tool_calls?: unknown[] }
        }[]
      }
    )?.choices?.[0]
    if ((choice?.message?.tool_calls?.length ?? 0) > 0)
      return { tried: "passed", status }
    return {
      tried: choice?.finish_reason === "length" ? "inconclusive" : "failed",
      status,
    }
  } catch {
    return { tried: "inconclusive", status: null }
  }
}

/**
 * One model looked up at its gateway (its record, else its entry in the
 * gateway's list) and tried with the probe, whatever PROBE_MODELS says: for
 * a model added while the service runs (model-changes.ts).
 */
export async function inspectModel(
  proxy: Pick<EgressProxy, "call">,
  gateway: string,
  model: string,
): Promise<{
  /** Whether the gateway's record or list has it (some list only a part). */
  listed: boolean
  info: ModelInfo
  tried: Tried
  status: number | null
}> {
  const [record, probe] = await Promise.all([
    recordOf(proxy, gateway, model).then(
      async (own) =>
        own ??
        (await listOf(proxy, gateway).catch(() => null))?.data?.find(
          (m) => m.id === model,
        ),
    ),
    tryModel(proxy, gateway, model),
  ])
  return { listed: record !== undefined, info: infoOf(record), ...probe }
}
