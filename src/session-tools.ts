import {
  BRANCH,
  BackendFailure,
  ENVIRONMENT_ID,
  GITHUB_REPO,
  Refusal,
} from "@kaperkunde/agent-sessions"
import { sessionServeOptions } from "@kaperkunde/agent-sessions/mcp"
import {
  annotationsFor,
  defineTool,
  ok,
  registerTools,
  type Tool,
} from "@kaperkunde/mcp"
import {
  McpServer,
  createMcpHandler,
  type ServerContext,
} from "@modelcontextprotocol/server"
import { z } from "zod"

import type { Environments } from "./environments.ts"
import type { Logger } from "./log.ts"
import type { Added, Repositories } from "./repositories.ts"
import { SERVER_VERSION } from "./version.ts"

/**
 * The tools this service gives the sessions themselves, as opencode's MCP
 * server `session` (settings.ts) on the loopback proxy: getting a repository
 * once the work turns out to need one.
 *
 * Which session calls is what opencode says in the call's `_meta`, never an
 * argument, so the model cannot name another. As with the rest of the proxy,
 * that guards against mistakes: the agent's shell runs as opencode's user and
 * reaches every session's folder anyway (README.md, "Security").
 */

/** Where opencode puts the calling session's id. */
const SESSION_META = "ai.opencode/sessionID"
const SESSION_ID = /^ses_[A-Za-z0-9]{8,80}$/

const MAX_ENVIRONMENTS = 100

function callerOf(request: ServerContext): string {
  const meta = request.mcpReq._meta as Record<string, unknown> | undefined
  const id = meta?.[SESSION_META]
  if (typeof id !== "string" || !SESSION_ID.test(id))
    throw new Refusal("Only a session of this service can call this.")
  return id
}

/** What the session reads: where the repository is and how to work in it. */
export function addedText({ repository: r, already, note }: Added): string {
  return [
    already
      ? `${r.repo} is in this session already, in ${r.directory}.`
      : `${r.repo} is ready in ${r.directory}.`,
    r.work_branch
      ? `It is a git worktree on the branch ${r.work_branch}, made from ${r.branch}: commit and push there.`
      : null,
    already || !r.environment_id
      ? null
      : `Its environment: ${r.environment_id}.`,
    note,
    `Your working directory has not changed: run commands and git for this repository in that folder. Before you work in it, read the AGENTS.md or CLAUDE.md at its top, if there is one, and follow it.`,
  ]
    .filter(Boolean)
    .join("\n")
}

export function repositoryTools(options: {
  /** Undefined until opencode answers. */
  repositories: () => Repositories | undefined
  environments: Environments
}): Tool[] {
  return [
    defineTool({
      name: "add_repository",
      title: "Add a repository to this session",
      description:
        "Get a GitHub repository into this session: it is cloned into a folder of this session, on a branch of its own, and its environment's setup script runs there. Use it as soon as the work concerns a repository that is not here yet; do not ask the owner to start another session, and do not clone it yourself. Call it once for each repository. If it fails, the answer says why and the session goes on.",
      input: z.object({
        repo: z
          .string()
          .regex(GITHUB_REPO)
          .describe("The GitHub repository, as owner/name."),
        branch: z
          .string()
          .regex(BRANCH)
          .optional()
          .describe(
            "The branch to start from. Left out: the repository's default branch.",
          ),
        environment_id: z
          .string()
          .regex(ENVIRONMENT_ID)
          .optional()
          .describe(
            "The environment to set it up with, an id from list_environments (default for none). Left out: the one this session was started in, or the one this repository had last.",
          ),
      }),
      annotations: annotationsFor({
        write: true,
        idempotent: true,
        openWorld: true,
      }),
      long: {
        stillGoing: ({ repo }) =>
          ok(
            `${repo} is still being set up. Call add_repository again with the same arguments to wait for it.`,
          ),
      },
      async run({ repo, branch, environment_id }, { request }) {
        const id = callerOf(request)
        const repositories = options.repositories()
        if (!repositories)
          throw new BackendFailure(
            "The service is still starting: try again in a moment.",
          )
        return ok(
          addedText(
            await repositories.add(id, {
              repo,
              branch,
              environmentId: environment_id,
            }),
          ),
        )
      },
    }),
    defineTool({
      name: "list_environments",
      title: "List environments",
      description:
        "List the environments add_repository can set a repository up with: each is a setup script and the tools it installs. Look here when a repository needs one that its name points to.",
      input: z.object({}),
      annotations: annotationsFor({ write: false }),
      async run() {
        const all = await options.environments.list(MAX_ENVIRONMENTS)
        return ok(all.map((e) => `${e.id}: ${e.name}`).join("\n"))
      },
    }),
  ]
}

/** The MCP server of those tools, as the proxy serves it. */
export function sessionToolsHandler(
  options: Parameters<typeof repositoryTools>[0] & { logger: Logger },
): (request: Request) => Promise<Response> {
  const tools = repositoryTools(options)
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: "session", version: SERVER_VERSION })
      registerTools(
        server,
        tools,
        sessionServeOptions({
          report: (event) =>
            options.logger.warn("session_tool_fault", {
              kind: event.kind,
              tool: event.tool,
            }),
        }),
      )
      return server
    },
    {
      legacy: "stateless",
      onerror: () => options.logger.warn("session_tools_error"),
    },
  )
  return (request) => handler.fetch(request)
}
