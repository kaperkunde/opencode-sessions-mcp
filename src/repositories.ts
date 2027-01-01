import { Refusal } from "@kaperkunde/agent-sessions"

import type { Environments, StoredEnvironment } from "./environments.ts"
import { call } from "./opencode/call.ts"
import type { OcSession, OpencodeClient } from "./opencode/client.ts"
import type { Workspaces } from "./workspaces.ts"

/**
 * The repositories of a session, kept in its metadata: the one it started
 * on, if any, and those added to it while it runs (add_repository,
 * session-tools.ts) or at its start (extra_repos). Each added one is a
 * worktree of its own in the session's folder, made by the same steps as a
 * start's (Workspaces.prepare), in its own environment.
 *
 * A session that started without a repository works in that folder, so what
 * is added is inside its directory. One that started on a repository works in
 * that repository's worktree: it gets a folder beside it, and a rule of its
 * own that lets it in there without a question.
 */

export type AddedRepository = {
  repo: string
  /** The branch it started from. */
  branch: string
  work_branch: string
  environment_id: string
  directory: string
}

/** Ours, kept on each session we start (opencode keeps it opaque). */
export type OurMetadata = {
  repo?: string
  branch?: string
  work_branch?: string
  environment_id?: string
  added?: AddedRepository[]
}

export function ours(session: OcSession): OurMetadata {
  const value = session.metadata?.ocs
  return value && typeof value === "object" ? (value as OurMetadata) : {}
}

/** Every repository of a session, the one it started on first. */
export function reposOf(meta: OurMetadata): string[] {
  return [
    ...(meta.repo ? [meta.repo] : []),
    ...(meta.added ?? []).map((a) => a.repo),
  ]
}

export type Added = {
  repository: AddedRepository
  /** It was there before: nothing was done. */
  already: boolean
  note: string | null
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** How many sessions back a repository's last environment is looked for. */
const LOOK_BACK = 100
/** How many sessions are read at a time when all of them are. */
const PAGE = 100

export class Repositories {
  readonly #client: OpencodeClient
  readonly #workspaces: Workspaces
  readonly #environments: Environments
  /** One at a time per session: each reads and writes its metadata. */
  readonly #queues = new Map<string, Promise<unknown>>()

  constructor(
    client: OpencodeClient,
    workspaces: Workspaces,
    environments: Environments,
  ) {
    this.#client = client
    this.#workspaces = workspaces
    this.#environments = environments
  }

  /** The conversation a session is part of: a subagent's is its parent's. */
  async #mainOf(id: string): Promise<OcSession> {
    for (let at = id; ;) {
      if ((await this.#client.sideMain(at)) !== null)
        throw new Refusal(
          "This is a side question: only the main conversation adds a repository.",
        )
      const session = await this.#client.getSession(at)
      if (!session.parentID) return session
      at = session.parentID
    }
  }

  /** Lets a session into a folder outside its directory, beside the rules it has. */
  async #letIn(id: string, folder: string): Promise<void> {
    const has = (await this.#client.getSession(id)).permissions ?? []
    const resource = `${folder}/*`
    if (has.some((rule) => rule.resource === resource)) return
    await this.#client.updateSession(id, {
      permissions: [
        ...has,
        { action: "external_directory", resource, effect: "allow" },
      ],
    })
  }

  /**
   * The environment for a repository: the one named; else, in a session
   * without a repository of its own, the one it was started in; else the one
   * this repository last had in another session; else the default.
   */
  async #environmentFor(
    meta: OurMetadata,
    repo: string,
    named: string | undefined,
  ): Promise<StoredEnvironment> {
    if (named) return this.#environments.get(named)
    const fallback = await this.#environments.get(undefined)
    const known = (id: string | undefined) => id && id !== fallback.id
    if (!meta.repo && known(meta.environment_id))
      return this.#environments.get(meta.environment_id)
    const { data } = await this.#client.listSessions({ limit: LOOK_BACK })
    for (const session of data) {
      const other = ours(session)
      const id =
        other.repo && same(other.repo, repo)
          ? other.environment_id
          : other.added?.find((a) => same(a.repo, repo))?.environment_id
      if (known(id)) return this.#environments.get(id)
    }
    return fallback
  }

  /** Runs `what` while nothing is added to the session. */
  async alone<T>(id: string, what: () => Promise<T>): Promise<T> {
    const before = this.#queues.get(id) ?? Promise.resolve()
    const run = before.catch(() => undefined).then(what)
    this.#queues.set(id, run)
    try {
      return await run
    } finally {
      if (this.#queues.get(id) === run) this.#queues.delete(id)
    }
  }

  /**
   * Removes the workspace of a session that opencode no longer has: its
   * worktrees with their branches, and its folder. What another session
   * works in too (a fork keeps its session's directory) stays until that
   * one goes. Answers the directories that could not be removed.
   */
  async cleanUp(gone: OcSession): Promise<string[]> {
    const meta = ours(gone)
    const at = gone.location?.directory
    const worktrees = [
      ...(meta.repo && meta.work_branch && at
        ? [{ repo: meta.repo, directory: at, workBranch: meta.work_branch }]
        : []),
      ...(meta.added ?? []).map((a) => ({
        repo: a.repo,
        directory: a.directory,
        workBranch: a.work_branch,
      })),
    ]
    const folders = new Set(
      [at, ...worktrees.map((w) => w.directory)]
        .map((d) => d && this.#workspaces.sessionFolderOf(d))
        .filter((d) => typeof d === "string"),
    )
    if (worktrees.length === 0 && folders.size === 0) return []
    const used = await this.#directories()
    const free = (directory: string) =>
      !used.some(
        (u) =>
          u === directory ||
          u.startsWith(`${directory}/`) ||
          directory.startsWith(`${u}/`),
      )
    const left: string[] = []
    const remove = async (directory: string, how: () => Promise<void>) => {
      if (free(directory)) await how().catch(() => left.push(directory))
    }
    for (const w of worktrees)
      await remove(w.directory, () => this.#workspaces.removeWorktree(w))
    for (const folder of folders)
      await remove(folder, () => this.#workspaces.removeFolder(folder))
    return left
  }

  /** Every directory a session works in, archived ones included. */
  async #directories(): Promise<string[]> {
    const out: string[] = []
    let cursor: string | undefined
    do {
      const page = await this.#client.listSessions({ limit: PAGE, cursor })
      for (const session of page.data) {
        if (session.location) out.push(session.location.directory)
        for (const added of ours(session).added ?? []) out.push(added.directory)
      }
      cursor =
        page.data.length === PAGE ? (page.cursor.next ?? undefined) : undefined
    } while (cursor)
    return out
  }

  /** Adds a repository to the session (or the subagent's session) `id`. */
  async add(
    id: string,
    asked: { repo: string; branch?: string; environmentId?: string },
  ): Promise<Added> {
    const main = await call(() => this.#mainOf(id))
    return this.alone(main.id, () => call(() => this.#add(main.id, id, asked)))
  }

  async #add(
    mainId: string,
    callerId: string,
    asked: { repo: string; branch?: string; environmentId?: string },
  ): Promise<Added> {
    const session = await this.#client.getSession(mainId)
    const meta = ours(session)
    const there = meta.added?.find((a) => same(a.repo, asked.repo))
    if (there) return { repository: there, already: true, note: null }
    const directory = session.location?.directory
    if (!directory)
      throw new Refusal("This session has no folder to add a repository to.")
    if (meta.repo && same(meta.repo, asked.repo))
      return {
        repository: {
          repo: meta.repo,
          branch: meta.branch ?? "",
          work_branch: meta.work_branch ?? "",
          environment_id: meta.environment_id ?? "",
          directory,
        },
        already: true,
        note: null,
      }
    const environment = await this.#environmentFor(
      meta,
      asked.repo,
      asked.environmentId,
    )
    // Its own directory when it started without a repository.
    const inside =
      !meta.repo && directory.startsWith(this.#workspaces.folderOf(""))
    const folder = inside ? directory : this.#workspaces.folderOf(mainId)
    const prepared = await this.#workspaces.prepare({
      repo: asked.repo,
      branch: asked.branch,
      setupScript: environment.setupScript,
      toolchain: environment.toolchain,
      folder,
    })
    const repository: AddedRepository = {
      repo: asked.repo,
      branch: prepared.branch,
      work_branch: prepared.workBranch,
      environment_id: environment.id,
      directory: prepared.directory,
    }
    await this.#client.updateSession(mainId, {
      metadata: {
        ...session.metadata,
        ocs: {
          ...meta,
          added: [...(meta.added ?? []), repository],
        } satisfies OurMetadata,
      },
    })
    // A subagent has its own copy of the rules, from when it was started.
    if (!inside)
      for (const id of new Set([mainId, callerId]))
        await this.#letIn(id, folder)
    return { repository, already: false, note: prepared.note }
  }
}
