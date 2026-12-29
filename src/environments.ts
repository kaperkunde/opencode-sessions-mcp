import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import { Refusal } from "./vendor/agent-sessions/core/errors.ts"
import type {
  Environment,
  EnvironmentSpec,
  MadeEnvironment,
  Tool,
} from "./vendor/agent-sessions/core/types.ts"

/**
 * Environments of a self-hosted provider are workspace templates: a setup
 * script run in each new worktree (opencode's project start command) and
 * a toolchain checked after it. They are kept in the service's own state
 * folder, which the agent's user cannot write, never in the workspace.
 *
 * `default` is always there: no setup script, no toolchain. A new one is
 * made by name and never changed afterwards (as every provider's
 * create_environment is). This provider does not control a session's
 * network: a session reaches what the container reaches, so an
 * environment that asks for less (or for more hosts) is refused rather
 * than pretended.
 */

export const ENVIRONMENT_KIND = "opencode_workspace"

export type StoredEnvironment = {
  id: string
  name: string
  setupScript: string
  toolchain: Tool[]
}

const DEFAULT: StoredEnvironment = {
  id: "default",
  name: "Default workspace",
  setupScript: "",
  toolchain: [],
}

const view = (e: StoredEnvironment): Environment => ({
  id: e.id,
  name: e.name,
  kind: ENVIRONMENT_KIND,
})

export class Environments {
  readonly #file: string
  #queue: Promise<unknown> = Promise.resolve()

  constructor(stateDir: string) {
    this.#file = join(stateDir, "environments.json")
  }

  async #read(): Promise<StoredEnvironment[]> {
    try {
      const value = JSON.parse(await readFile(this.#file, "utf8")) as unknown
      return Array.isArray(value) ? (value as StoredEnvironment[]) : []
    } catch {
      return []
    }
  }

  async list(limit: number): Promise<Environment[]> {
    return [DEFAULT, ...(await this.#read())].slice(0, limit).map(view)
  }

  /** The environment a start names, or the default; a Refusal for none. */
  async get(id: string | undefined): Promise<StoredEnvironment> {
    if (!id || id === DEFAULT.id) return DEFAULT
    const found = (await this.#read()).find((e) => e.id === id)
    if (!found)
      throw new Refusal(
        `No environment ${id}: list_environments shows the ones there are.`,
      )
    return found
  }

  create(spec: EnvironmentSpec): Promise<MadeEnvironment> {
    const run = this.#queue.then(async () => {
      if (!spec.network.defaultHosts || spec.network.allowedHosts.length > 0)
        throw new Refusal(
          "This provider does not control a session's network (it reaches what the service's container reaches): leave default_hosts on and allowed_hosts empty.",
        )
      const all = await this.#read()
      const same = all.find((e) => e.name === spec.name)
      if (same || spec.name === DEFAULT.name)
        return {
          environment: view(same ?? DEFAULT),
          created: false,
          note: "One of that name was there, and was left as it is.",
        }
      const id = `env_${
        spec.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "_")
          .replace(/^_|_$/g, "")
          .slice(0, 40) || "workspace"
      }_${all.length + 1}`
      const made: StoredEnvironment = {
        id,
        name: spec.name,
        setupScript: spec.setupScript,
        toolchain: spec.toolchain,
      }
      await mkdir(dirname(this.#file), { recursive: true })
      const temporary = `${this.#file}.${process.pid}.tmp`
      await writeFile(temporary, JSON.stringify([...all, made], null, 2), {
        mode: 0o600,
      })
      await rename(temporary, this.#file)
      return {
        environment: view(made),
        created: true,
        note: "Its setup script runs in each new session's worktree, then its toolchain is checked.",
      }
    })
    this.#queue = run.catch(() => undefined)
    return run
  }
}
