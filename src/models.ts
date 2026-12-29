import type { Gateway } from "./config.ts"

/**
 * How a model id callers use maps to opencode's provider and model, and
 * back. The main gateway is opencode's provider `gateway`, its models
 * named as the gateway names them; another gateway is the provider
 * `gateway-<name>`, its models named `<name>/<the gateway's id>` to
 * callers. The egress proxy routes each provider to its own gateway, so
 * the prefix decides where a request goes and which key it carries.
 */

export const MAIN_PROVIDER = "gateway"

export type ModelRef = { providerID: string; id: string }

export function providerOf(gateway: Gateway, index: number): string {
  return index === 0 ? MAIN_PROVIDER : `${MAIN_PROVIDER}-${gateway.name}`
}

export class ModelIds {
  readonly #gateways: Gateway[]

  constructor(gateways: Gateway[]) {
    this.#gateways = gateways
  }

  /** The gateway a caller's id goes to, and the id that gateway knows. */
  route(id: string): { gateway: Gateway; index: number; model: string } {
    const slash = id.indexOf("/")
    if (slash > 0) {
      const name = id.slice(0, slash)
      const index = this.#gateways.findIndex((g, i) => i > 0 && g.name === name)
      if (index > 0)
        return {
          gateway: this.#gateways[index]!,
          index,
          model: id.slice(slash + 1),
        }
    }
    return { gateway: this.#gateways[0]!, index: 0, model: id }
  }

  toRef(id: string): ModelRef {
    const { gateway, index, model } = this.route(id)
    return { providerID: providerOf(gateway, index), id: model }
  }

  /** A caller's id for opencode's model, or null for a provider not ours. */
  fromRef(ref: ModelRef | undefined): string | null {
    if (!ref) return null
    if (ref.providerID === MAIN_PROVIDER) return ref.id
    const index = this.#gateways.findIndex(
      (g, i) => i > 0 && providerOf(g, i) === ref.providerID,
    )
    return index > 0 ? `${this.#gateways[index]!.name}/${ref.id}` : null
  }

  /** The gateway behind one of opencode's providers. */
  gatewayOf(providerID: string | undefined): Gateway | undefined {
    return this.#gateways.find((g, i) => providerOf(g, i) === providerID)
  }
}
