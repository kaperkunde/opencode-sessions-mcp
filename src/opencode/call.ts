import { BackendFailure, NotFound, Refusal } from "@kaperkunde/agent-sessions"

import { OpencodeError } from "./client.ts"

/** opencode's failures, in words a caller can act on. */
export async function call<T>(what: () => Promise<T>): Promise<T> {
  try {
    return await what()
  } catch (error) {
    if (error instanceof OpencodeError) {
      if (error.status === 404)
        throw new NotFound("No such session (or it is gone).")
      if (error.status === 400 || error.status === 409)
        throw new Refusal(`opencode refused it: ${error.message.slice(0, 300)}`)
      throw new BackendFailure(
        `opencode failed (${error.status}). Try again; if it goes on, check the service's logs in PCP.`,
      )
    }
    if (error instanceof Refusal || error instanceof BackendFailure) throw error
    throw new BackendFailure(
      "opencode did not answer. The service may be starting; try again in a moment.",
    )
  }
}
