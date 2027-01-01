import { readFileSync } from "node:fs"
import { join } from "node:path"

import { BackendFailure, MODEL_ID, Refusal } from "@kaperkunde/agent-sessions"
import { z } from "zod"

import type { Gateway, Limits, Price } from "./config.ts"
import type { Logger } from "./log.ts"
import { ModelIds, providerOf } from "./models.ts"
import {
  byGateway,
  inspectModel,
  modelOf,
  notesOn,
  type Catalogue,
  type CatalogueModel,
} from "./opencode/catalogue.ts"
import type { OpencodeClient } from "./opencode/client.ts"
import { atomicWrite } from "./opencode/process.ts"
import { refusalText, type EgressProxy } from "./opencode/proxy.ts"

/**
 * What the owner changes in the list of models while the service runs: models
 * added and removed, and the default. The variables (MODELS, DEFAULT_MODEL and
 * the rest) stay what the catalogue is worked out from at start; the changes
 * are laid over it, and win where both name a model. Dropping them all
 * (`reset`) is the variables alone again.
 *
 * They are kept in the service's own state folder, which the agent's user can
 * neither read nor write, with what was found of each model when it was added,
 * so a restart asks the gateway nothing about them. They name a gateway and a
 * model, never an address or a key: one whose gateway is no longer set up is
 * kept, and left alone until it is.
 *
 * A change goes to opencode as a new config file, which it takes up while its
 * sessions go on (process.ts writeSettings), and counts once opencode shows it.
 */

const LIMITS = z.object({
  context: z.number().int(),
  output: z.number().int().optional(),
})
const PRICE = z.object({ input: z.number(), output: z.number() })
const NAMED = z.object({ gateway: z.string(), model: z.string() })
const ADDED = NAMED.extend({
  /** What its gateway said of it. */
  info: z.object({
    label: z.string().nullable(),
    context: z.number().nullable(),
    output: z.number().nullable(),
    tools: z.boolean().nullable(),
    vision: z.boolean().nullable(),
    price: PRICE.nullable(),
  }),
  probe: z.enum(["passed", "refused", "inconclusive"]),
  /** Given by the owner: these win over the variables and the gateway. */
  limits: LIMITS.optional(),
  price: PRICE.optional(),
})
const SAVED = z.object({
  added: z.array(ADDED),
  removed: z.array(NAMED),
  default: NAMED.optional(),
})

type Named = z.infer<typeof NAMED>
type Saved = z.infer<typeof SAVED>

/** The variables' catalogue with changes laid over it. */
type Effective = {
  models: CatalogueModel[]
  defaultModel: string
  /** Still to be tried: in opencode's config, not in the list. */
  pending: CatalogueModel[]
  /** The ids a change names, of gateways that are set up. */
  changed: Set<string>
}

const NONE: Saved = { added: [], removed: [] }

const without = <T extends Named>(list: T[], { gateway, model }: Named) =>
  list.filter((m) => m.gateway !== gateway || m.model !== model)

/** How the running opencode gets a change. */
export type Live = {
  client: Pick<OpencodeClient, "models" | "defaultModel">
  write(models: CatalogueModel[], defaultModel: string): Promise<void>
}

/** How long opencode has to show a change; it takes well under a second. */
const LIVE_TIMEOUT_MS = 10_000
const LIVE_POLL_MS = 50

export class ModelChanges implements Pick<Catalogue, "models" | "notes"> {
  readonly gateways: string[]
  readonly #options: ConstructorParameters<typeof ModelChanges>[0]
  readonly #file: string
  readonly #ids: ModelIds
  #saved: Saved
  #live: Live | undefined
  #queue: Promise<unknown> = Promise.resolve()

  constructor(options: {
    gateways: Gateway[]
    /** DEFAULT_MODEL, PRICES and MODEL_LIMITS. */
    defaultModel: string
    prices: Record<string, Price>
    limits: Record<string, Limits>
    /** What the variables come to. */
    catalogue: Pick<Catalogue, "models" | "pending" | "found">
    proxy: Pick<EgressProxy, "call">
    stateDir: string
    logger: Logger
    liveTimeoutMs?: number
  }) {
    this.#options = options
    this.#ids = new ModelIds(options.gateways)
    this.gateways = options.gateways.map((g) => g.name)
    this.#file = join(options.stateDir, "models.json")
    this.#saved = this.#read()
  }

  #read(): Saved {
    let text: string
    try {
      text = readFileSync(this.#file, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        this.#options.logger.error("model_changes_unreadable")
      return NONE
    }
    try {
      return SAVED.parse(JSON.parse(text))
    } catch {
      this.#options.logger.error("model_changes_unreadable", {
        message: "models.json is damaged: the variables alone are used.",
      })
      return NONE
    }
  }

  /** From here on a change reaches opencode; before, there are none. */
  connect(live: Live): void {
    this.#live = live
  }

  /** The id callers use, or null for a gateway that is not set up. */
  #idOf({ gateway, model }: Named): string | null {
    const index = this.gateways.indexOf(gateway)
    return index < 0 ? null : index === 0 ? model : `${gateway}/${model}`
  }

  #named(id: string): Named {
    const { gateway, model } = this.#ids.route(id)
    return { gateway: gateway.name, model }
  }

  /** The variables' catalogue with these changes over it. */
  #over(saved: Saved): Effective {
    const { catalogue, gateways, limits, prices } = this.#options
    const added = saved.added.flatMap((a) => {
      const id = this.#idOf(a)
      if (id === null) return []
      const index = this.gateways.indexOf(a.gateway)
      return modelOf({
        id,
        gateway: a.gateway,
        model: a.model,
        providerID: providerOf(gateways[index]!, index),
        source: "listed",
        probe: a.probe,
        info: a.info,
        limits: a.limits ?? limits[id],
        price: a.price ?? prices[id],
      })
    })
    const changed = new Set([
      ...added.map((m) => m.id),
      ...saved.removed.map((m) => this.#idOf(m)).filter((id) => id !== null),
    ])
    const kept = (m: CatalogueModel) => !changed.has(m.id)
    const models = [...catalogue.models.filter(kept), ...added]
    // A default that is not there (its gateway is gone, say) leaves
    // DEFAULT_MODEL, which is then there even if it was removed.
    const chosen = saved.default ? this.#idOf(saved.default) : null
    const found = models.some((m) => m.id === chosen)
    const defaultModel = found ? chosen! : this.#options.defaultModel
    if (!models.some((m) => m.id === defaultModel))
      models.push(...catalogue.models.filter((m) => m.id === defaultModel))
    models.sort(byGateway(gateways))
    return {
      models,
      defaultModel,
      pending: catalogue.pending.filter(kept),
      changed,
    }
  }

  get models(): CatalogueModel[] {
    return this.#over(this.#saved).models
  }

  /** What opencode's config has: also those still to be tried. */
  get configured(): CatalogueModel[] {
    const { models, pending } = this.#over(this.#saved)
    return [...models, ...pending]
  }

  get defaultModel(): string {
    return this.#over(this.#saved).defaultModel
  }

  get notes(): string[] {
    const saved = this.#saved
    const { models, changed, defaultModel } = this.#over(saved)
    const found = this.#options.catalogue.found.filter(
      (note) =>
        ![...changed].some(
          (id) => note.startsWith(`${id}: `) || note.startsWith(`${id} (`),
        ),
    )
    const names = (list: Named[]) =>
      list.map((m) => this.#idOf(m)).filter((id) => id !== null)
    const added = names(saved.added)
    const removed = names(saved.removed)
    const chosen = saved.default && this.#idOf(saved.default)
    const parts = [
      added.length ? `added ${added.join(", ")}` : null,
      removed.length ? `removed ${removed.join(", ")}` : null,
      chosen ? `default ${chosen}` : null,
    ].filter(Boolean)
    const gone = new Set(
      [
        ...saved.added,
        ...saved.removed,
        ...(saved.default ? [saved.default] : []),
      ]
        .map((m) => m.gateway)
        .filter((name) => !this.gateways.includes(name)),
    )
    return [
      ...(parts.length
        ? [
            `Changed with this service's tools, which win over its variables: ${parts.join("; ")}. reset_models goes back to the variables alone.`,
          ]
        : []),
      ...(saved.default && chosen !== defaultModel
        ? [
            `The default chosen with set_default_model (${saved.default.gateway}: ${saved.default.model}) is not available: ${defaultModel} (DEFAULT_MODEL) is used.`,
          ]
        : []),
      ...(gone.size
        ? [
            `Changes kept for a gateway that is not set up now: ${[...gone].join(", ")}.`,
          ]
        : []),
      ...notesOn(models, found),
    ]
  }

  /** One change after another. */
  #next<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(work)
    this.#queue = run.catch(() => undefined)
    return run
  }

  /** Whether opencode has these models as they should be, and the default. */
  async #shows(next: Effective, ids: Set<string>) {
    const { client } = this.#live!
    const [models, fallback] = await Promise.all([
      client.models(),
      client.defaultModel(),
    ])
    if (this.#ids.fromRef(fallback ?? undefined) !== next.defaultModel)
      return false
    return [...ids].every((id) => {
      const want = [...next.models, ...next.pending].find((m) => m.id === id)
      const have = models.find((m) => m.enabled && this.#ids.fromRef(m) === id)
      if (!want || !have) return !want && !have
      return (
        have.limit?.context === want.context &&
        have.limit?.output === want.output
      )
    })
  }

  /** Hands opencode the change, sees it there, and keeps it; or none of it. */
  async #apply(saved: Saved): Promise<void> {
    const live = this.#live
    if (!live)
      throw new BackendFailure(
        "The service is still starting: try again in a moment.",
      )
    const before = this.#over(this.#saved)
    const next = this.#over(saved)
    const write = (to: typeof next) =>
      live.write([...to.models, ...to.pending], to.defaultModel)
    const ids = new Set([...before.changed, ...next.changed])
    try {
      await write(next)
      const deadline =
        Date.now() + (this.#options.liveTimeoutMs ?? LIVE_TIMEOUT_MS)
      while (!(await this.#shows(next, ids).catch(() => false))) {
        if (Date.now() > deadline) throw new Error("not taken up")
        await new Promise((r) => setTimeout(r, LIVE_POLL_MS))
      }
      await atomicWrite(this.#file, JSON.stringify(saved, null, 2), 0o600)
    } catch (error) {
      this.#options.logger.error("model_change_failed", {
        message: error instanceof Error ? error.message : undefined,
      })
      await write(before).catch(() => undefined)
      throw new BackendFailure(
        "The change could not be made, and the models are as they were: opencode did not take it up, or it could not be saved. The service's logs in PCP say which.",
      )
    }
    this.#saved = saved
  }

  /** Looks a model up at its gateway, tries it, and adds it (or its new limits and price). */
  add(
    { gateway, model }: Named,
    set: { limits?: Limits; price?: Price } = {},
  ): Promise<{ model: CatalogueModel; untried: string | null }> {
    return this.#next(async () => {
      const id = this.#idOf({ gateway, model })
      if (id === null)
        throw new Refusal(
          `There is no gateway ${gateway} here (${this.gateways.join(", ")}): the owner adds one in the service's variables.`,
        )
      if (!MODEL_ID.test(id) || model.includes(".."))
        throw new Refusal("That is not a model id.")
      const routed = this.#named(id)
      if (routed.gateway !== gateway)
        throw new Refusal(
          `${model} starts with the name of another gateway: for a model of ${routed.gateway}, give gateway ${routed.gateway} and model ${routed.model}.`,
        )
      const { limits } = set
      if (limits?.output !== undefined && limits.output >= limits.context)
        throw new Refusal("limits.output is less than limits.context.")

      const seen = await inspectModel(this.#options.proxy, gateway, model)
      const { tried, status, info } = seen
      if (tried === "failed")
        throw new Refusal(
          status === 200
            ? `${id} answers, but did not call a tool when it was tried, and a session needs a model that does. Nothing was changed.`
            : `${seen.listed ? `The gateway ${gateway} lists ${model}, but` : `The gateway ${gateway} does not take ${model}: it`} answered ${status} when the model was tried with a tool. Check the name, and that the model is enabled there. Nothing was changed.`,
        )
      let untried: string | null = null
      if (tried !== "passed") {
        untried =
          typeof tried === "object"
            ? refusalText(gateway, tried.refused)
            : `The gateway ${gateway} gave no clear answer${status ? ` (${status})` : ""}.`
        // Listed untried, as at start; but only one the gateway knows.
        if (!seen.listed || info.tools === false)
          throw new BackendFailure(
            `${id} could not be tried, and the gateway ${seen.listed ? "does not mark it for tool use" : "does not list it"}. ${untried} Nothing was changed: try again later.`,
          )
      }
      const named = { gateway, model }
      await this.#apply({
        ...this.#saved,
        added: [
          ...without(this.#saved.added, named),
          {
            ...named,
            info,
            probe: typeof tried === "object" ? "refused" : tried,
            ...set,
          },
        ],
        removed: without(this.#saved.removed, named),
      })
      this.#options.logger.info("model_added", { model: id })
      return { model: this.models.find((m) => m.id === id)!, untried }
    })
  }

  remove(id: string): Promise<void> {
    return this.#next(async () => {
      if (!this.configured.some((m) => m.id === id))
        throw new Refusal(
          `${id} is not in the list: list_models shows the ids.`,
        )
      if (id === this.defaultModel)
        throw new Refusal(
          `${id} is the default: choose another with set_default_model first.`,
        )
      const named = this.#named(id)
      const { catalogue, gateways } = this.#options
      const gateway = gateways.find((g) => g.name === named.gateway)!
      // Whether the variables would bring it (back).
      const theirs =
        gateway.discover ||
        gateway.models.includes(named.model) ||
        id === this.#options.defaultModel ||
        [...catalogue.models, ...catalogue.pending].some((m) => m.id === id)
      await this.#apply({
        ...this.#saved,
        added: without(this.#saved.added, named),
        removed: [
          ...without(this.#saved.removed, named),
          ...(theirs ? [named] : []),
        ],
      })
      this.#options.logger.info("model_removed", { model: id })
    })
  }

  setDefault(id: string): Promise<void> {
    return this.#next(async () => {
      if (!this.models.some((m) => m.id === id))
        throw new Refusal(
          `${id} is not in the list: list_models shows the ids, and add_model adds one.`,
        )
      await this.#apply({ ...this.#saved, default: this.#named(id) })
      this.#options.logger.info("model_default", { model: id })
    })
  }

  /** Drops every change: the variables alone. */
  reset(): Promise<void> {
    return this.#next(async () => {
      await this.#apply(NONE)
      this.#options.logger.info("model_changes_dropped")
    })
  }
}
