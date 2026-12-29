import type { Tool } from "./vendor/agent-sessions/core/types.ts"
import { BackendFailure, Refusal } from "./vendor/agent-sessions/core/errors.ts"
import { GITHUB_REPO, BRANCH } from "./vendor/agent-sessions/core/start.ts"
import type { OpencodeClient } from "./opencode/client.ts"

/**
 * Where a new session works: a clone of its repository under the
 * workspace volume (`<root>/repos/<owner>/<name>`, made once, fetched
 * after), and a git worktree of it per session, made by opencode (which
 * runs the environment's setup script in it), on a branch of its own
 * (`ocs/<name>`). Every command runs through opencode's own shell route,
 * as the agent's user, from checked fields quoted here: never a shell
 * string from anyone.
 */

export type Prepared = {
  directory: string
  workBranch: string
  /** What did not go as asked but did not stop it (a tool check). */
  note: string | null
}

/** One shell word, single-quoted. */
export function quote(word: string): string {
  return `'${word.replace(/'/g, `'"'"'`)}'`
}

const CLONE_TIMEOUT_MS = 10 * 60_000
const CHECK_TIMEOUT_MS = 60_000

export class Workspaces {
  readonly #client: OpencodeClient
  readonly #root: string
  readonly #name: () => string
  /** One start at a time per repository: the setup script is per project. */
  readonly #locks = new Map<string, Promise<unknown>>()

  constructor(client: OpencodeClient, root: string, name: () => string) {
    this.#client = client
    this.#root = root
    this.#name = name
  }

  async #sh(command: string, cwd: string, timeoutMs: number, what: string) {
    const { exit, output } = await this.#client.runShell(
      command,
      cwd,
      timeoutMs,
    )
    if (exit !== 0)
      throw new BackendFailure(
        `${what} failed${exit === null ? " (timed out)" : ` (exit ${exit})`}: ${output.trim().split("\n").slice(-3).join(" | ").slice(0, 400)}`,
      )
    return output
  }

  /** The clone of a repository, made or brought up to date. */
  async #clone(repo: string, branch?: string): Promise<string> {
    const [owner, name] = repo.split("/") as [string, string]
    const parent = `${this.#root}/repos/${owner}`
    const checkout = `${parent}/${name}`
    const url = `https://github.com/${owner}/${name}.git`
    const which = branch ? ` --branch ${quote(branch)}` : ""
    await this.#sh(
      [
        `mkdir -p ${quote(parent)}`,
        `if [ -d ${quote(`${checkout}/.git`)} ]; then`,
        `  git -C ${quote(checkout)} fetch --quiet origin${branch ? ` ${quote(branch)}` : ""};`,
        `else`,
        `  git clone --quiet${which} -- ${quote(url)} ${quote(checkout)};`,
        `fi`,
      ].join("\n"),
      this.#root,
      CLONE_TIMEOUT_MS,
      `Getting ${repo}${branch ? ` (${branch})` : ""}`,
    )
    return checkout
  }

  /** Clones a repository ahead of its first session (WORKSPACE_REPO). */
  warm(repo: string): Promise<string> {
    if (!GITHUB_REPO.test(repo)) throw new Refusal("repo is owner/name.")
    return this.#locked(repo, () => this.#clone(repo))
  }

  #locked<T>(repo: string, run: () => Promise<T>): Promise<T> {
    const key = repo.toLowerCase()
    const previous = this.#locks.get(key) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(run)
    this.#locks.set(key, next)
    void next
      .finally(() => {
        if (this.#locks.get(key) === next) this.#locks.delete(key)
      })
      .catch(() => undefined)
    return next
  }

  prepare(asked: {
    repo: string
    branch: string
    setupScript: string
    toolchain?: Tool[]
  }): Promise<Prepared> {
    if (!GITHUB_REPO.test(asked.repo) || !BRANCH.test(asked.branch))
      throw new Refusal("repo is owner/name and branch a branch name.")
    return this.#locked(asked.repo, () => this.#prepare(asked))
  }

  async #prepare(asked: {
    repo: string
    branch: string
    setupScript: string
    toolchain?: Tool[]
  }): Promise<Prepared> {
    const checkout = await this.#clone(asked.repo, asked.branch)
    const projectID = await this.#client.projectOf(checkout)
    await this.#client.updateProject(projectID, {
      commands: { start: asked.setupScript },
    })
    const work = this.#name()
    const { directory } = await this.#client.createWorktree({
      projectID,
      name: work,
      branch: `origin/${asked.branch}`,
    })
    const workBranch = `ocs/${work}`
    await this.#sh(
      `git switch --quiet -c ${quote(workBranch)}`,
      directory,
      CHECK_TIMEOUT_MS,
      "Making the session's branch",
    )
    const failed: string[] = []
    for (const tool of asked.toolchain ?? []) {
      const { exit, output } = await this.#client.runShell(
        tool.check,
        directory,
        CHECK_TIMEOUT_MS,
      )
      if (exit !== 0 || !output.includes(tool.version))
        failed.push(`${tool.name} ${tool.version}`)
    }
    return {
      directory,
      workBranch,
      note: failed.length
        ? `Its environment's toolchain check did not find: ${failed.join(", ")}.`
        : null,
    }
  }
}
