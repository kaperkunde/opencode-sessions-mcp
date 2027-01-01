import {
  BRANCH,
  BackendFailure,
  GITHUB_REPO,
  Refusal,
  type Tool,
} from "@kaperkunde/agent-sessions"
import { OpencodeError, type OpencodeClient } from "./opencode/client.ts"

/**
 * Where a new session works: a clone of its repository under the
 * workspace volume (`<root>/repos/<owner>/<name>`, made once, fetched
 * after), and a git worktree of it per session, made by opencode (which
 * runs the environment's setup script in it), on a branch of its own
 * (`ocs/<name>`). A session that starts without a repository gets an empty
 * folder (`<root>/sessions/<name>`), and the worktree of each repository it
 * adds goes in there. Every command runs through opencode's own shell route,
 * as the agent's user, from checked fields quoted here: never a shell
 * string from anyone.
 */

export type Prepared = {
  directory: string
  /** The branch it started from: the one asked for, or the repository's default. */
  branch: string
  workBranch: string
  /** What did not go as asked but did not stop it (a tool check). */
  note: string | null
}

export type Asked = {
  repo: string
  /** Left out: the repository's default branch. */
  branch?: string
  setupScript: string
  toolchain?: Tool[]
  /** The folder its worktree goes in; opencode's own place without it. */
  folder?: string
}

/** One shell word, single-quoted. */
export function quote(word: string): string {
  return `'${word.replace(/'/g, `'"'"'`)}'`
}

/** Why git could not get a repository, in plain words where it is known. */
function gitProblem(repo: string, branch: string | undefined, output: string) {
  if (
    /could not read Username|Repository not found|Authentication failed|returned error: 40[134]/i.test(
      output,
    )
  )
    return `There is no repository ${repo} on GitHub that this service can read: check the name, and that it is public or that the service has access to it.`
  if (
    branch &&
    /Remote branch .* not found|couldn't find remote ref/i.test(output)
  )
    return `${repo} has no branch ${branch}.`
  return null
}

/**
 * A setup script's failure, with what it said last. opencode took the
 * worktree away again, and its own words start with the whole script.
 */
function setupProblem(error: unknown, script: string) {
  const failed =
    script !== "" &&
    error instanceof OpencodeError &&
    /^Command failed \(exit (\d+)\)/.exec(error.message)
  if (!failed) return null
  const said = error.message.slice(
    error.message.indexOf(script) + script.length,
  )
  return new BackendFailure(
    `The environment's setup script failed (exit ${failed[1]})${said.replace(/^:/, "").trimEnd().split("\n").slice(-3).join(" | ").slice(-400).replace(/^ */, ": ")}`,
  )
}

const CLONE_TIMEOUT_MS = 10 * 60_000
const CHECK_TIMEOUT_MS = 60_000
const REMOVE_TIMEOUT_MS = 60_000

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

  async #sh(
    command: string,
    cwd: string,
    timeoutMs: number,
    what: string,
    plain?: (output: string) => string | null,
  ) {
    const { exit, output } = await this.#client.runShell(
      command,
      cwd,
      timeoutMs,
    )
    if (exit !== 0)
      throw new BackendFailure(
        plain?.(output) ??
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
      (output) => gitProblem(repo, branch, output),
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

  prepare(asked: Asked): Promise<Prepared> {
    if (
      !GITHUB_REPO.test(asked.repo) ||
      (asked.branch !== undefined && !BRANCH.test(asked.branch))
    )
      throw new Refusal("repo is owner/name and branch a branch name.")
    return this.#locked(asked.repo, () => this.#prepare(asked))
  }

  /** Where a session's own repositories go: `<root>/sessions/<name>`. */
  folderOf(name: string): string {
    return `${this.#root}/sessions/${name}`
  }

  /** An empty folder for a session that starts without a repository. */
  async emptyFolder(): Promise<string> {
    const folder = this.folderOf(this.#name())
    await this.#sh(
      `mkdir -p ${quote(folder)}`,
      this.#root,
      CHECK_TIMEOUT_MS,
      "Making the session's folder",
    )
    return folder
  }

  /** The session's own folder that `directory` is, or is right inside of. */
  sessionFolderOf(directory: string): string | null {
    const root = this.folderOf("")
    if (!directory.startsWith(root)) return null
    const name = directory.slice(root.length).split("/")[0]!
    return /^[A-Za-z0-9_-]+$/.test(name) ? this.folderOf(name) : null
  }

  /** Removes a folder of a session's own, with all that is in it. */
  async removeFolder(folder: string): Promise<void> {
    if (this.sessionFolderOf(folder) !== folder)
      throw new Refusal("That is not a session's folder.")
    await this.#sh(
      `rm -rf -- ${quote(folder)}`,
      this.#root,
      REMOVE_TIMEOUT_MS,
      "Removing the session's folder",
    )
  }

  /**
   * Takes back what `prepare` made: the worktree, changed files and all, and
   * its branch. The clone stays, as other sessions have worktrees of it.
   */
  async removeWorktree(made: {
    repo: string
    directory: string
    workBranch: string
  }): Promise<void> {
    if (!GITHUB_REPO.test(made.repo)) throw new Refusal("repo is owner/name.")
    const checkout = `${this.#root}/repos/${made.repo}`
    await this.#client
      .deleteWorktree({
        projectID: await this.#client.projectOf(checkout),
        directory: made.directory,
        force: true,
      })
      .catch((error: unknown) => {
        // The agent may have removed it: then only git's record is left.
        if (
          !(error instanceof OpencodeError) ||
          !error.message.startsWith("Worktree directory unavailable")
        )
          throw error
      })
    if (!made.workBranch.startsWith("ocs/")) return
    const branch = quote(made.workBranch)
    await this.#sh(
      [
        "git worktree prune",
        `if git show-ref --verify --quiet refs/heads/${branch}; then`,
        `  git branch --quiet -D -- ${branch};`,
        "fi",
      ].join("\n"),
      checkout,
      CHECK_TIMEOUT_MS,
      "Removing the session's branch",
    )
  }

  /** The branch a repository's owner made its default. */
  async #defaultBranch(repo: string, checkout: string): Promise<string> {
    const output = await this.#sh(
      "git remote set-head origin --auto >/dev/null && git symbolic-ref --short refs/remotes/origin/HEAD",
      checkout,
      CHECK_TIMEOUT_MS,
      `Finding the default branch of ${repo}`,
    )
    const branch = output.trim().replace(/^origin\//, "")
    if (!BRANCH.test(branch))
      throw new BackendFailure(
        `The default branch of ${repo} could not be read: name a branch.`,
      )
    return branch
  }

  async #prepare(asked: Asked): Promise<Prepared> {
    const checkout = await this.#clone(asked.repo, asked.branch)
    const branch =
      asked.branch ?? (await this.#defaultBranch(asked.repo, checkout))
    const projectID = await this.#client.projectOf(checkout)
    await this.#client.updateProject(projectID, {
      commands: { start: asked.setupScript },
    })
    const work = this.#name()
    const { directory } = await this.#client
      .createWorktree({
        projectID,
        name: asked.folder ? asked.repo.split("/")[1]! : work,
        branch: `origin/${branch}`,
        ...(asked.folder ? { directory: asked.folder } : {}),
      })
      .catch((error: unknown) => {
        throw setupProblem(error, asked.setupScript) ?? error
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
      branch,
      workBranch,
      note: failed.length
        ? `Its environment's toolchain check did not find: ${failed.join(", ")}.`
        : null,
    }
  }
}
