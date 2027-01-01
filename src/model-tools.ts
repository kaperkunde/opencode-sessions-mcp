import { MODEL_ID } from "@kaperkunde/agent-sessions"
import { annotationsFor, defineTool, ok, type Tool } from "@kaperkunde/mcp"
import { z } from "zod"

import type { ModelChanges } from "./model-changes.ts"
import type { CatalogueModel } from "./opencode/catalogue.ts"

/**
 * This service's own tools beside the shared ones, for its caller (PCP) and
 * never for a session: they change which models sessions may use while the
 * service runs (model-changes.ts). Gateways, their addresses and keys stay the
 * service's variables: no argument here takes one.
 */

const modelId = z.string().regex(MODEL_ID)

const LASTS =
  "The change is made at once, running sessions go on, and it is kept over a restart."

/** What was found of a model, for the one who added it. */
function foundText(m: CatalogueModel, untried: string | null): string {
  const tokens = (n: number) => n.toLocaleString("en-US")
  return [
    `${m.id} is in the list: start_session, send_message and /model take it.`,
    untried
      ? `It was added untried, as the gateway lists it. ${untried}`
      : "It called a tool when it was tried.",
    m.contextFrom
      ? `Context: ${tokens(m.context)} tokens, answers up to ${tokens(m.output)}.`
      : `Context: the gateway does not say; ${tokens(m.context)} tokens are assumed, answers up to ${tokens(m.output)} (limits sets them).`,
    m.price
      ? `Price: $${m.price.input} in and $${m.price.output} out per million tokens.`
      : "Price: not known, so its sessions show no cost (price sets it).",
    m.vision === null ? null : `Images: ${m.vision ? "yes" : "no"}.`,
  ]
    .filter(Boolean)
    .join("\n")
}

export function modelTools(changes: ModelChanges): Tool[] {
  const [main, ...others] = changes.gateways
  return [
    defineTool({
      name: "add_model",
      title: "Add a model",
      description: `Add a model of a gateway that is set up here to the ones sessions may use. It is looked up at the gateway and tried with one tiny tool call; the answer says what was found, and a model that does not exist or calls no tool is not added. For a model already in the list, this looks it up again and sets its limits and price. ${LASTS} Gateways and their keys are the service's variables in PCP, not set here.`,
      input: z.object({
        gateway: z
          .enum(changes.gateways as [string, ...string[]])
          .describe(
            `The gateway that serves it. ${main} is the main one${others.length ? `; the ids of another's models start with its name (${others.map((name) => `${name}/…`).join(", ")})` : ""}.`,
          ),
        model: modelId.describe(
          "The model as that gateway names it, such as openai/gpt-5.4-mini, without the gateway's name in front.",
        ),
        limits: z
          .object({
            context: z
              .number()
              .int()
              .min(1024)
              .max(99_999_999)
              .describe("Its context window, in tokens."),
            output: z
              .number()
              .int()
              .min(16)
              .max(9_999_999)
              .optional()
              .describe("Its longest answer, in tokens; less than context."),
          })
          .optional()
          .describe(
            "Left out: the service's MODEL_LIMITS, else what the gateway says, else 128000 and 8192.",
          ),
        price: z
          .object({
            input: z
              .number()
              .min(0)
              .describe("USD per million tokens it reads."),
            output: z
              .number()
              .min(0)
              .describe("USD per million tokens it writes."),
          })
          .optional()
          .describe(
            "Left out: the service's PRICES, else what the gateway says.",
          ),
      }),
      annotations: annotationsFor({
        write: true,
        idempotent: true,
        openWorld: true,
      }),
      long: {
        stillGoing: ({ model }) =>
          ok(
            `${model} is still being tried at its gateway. list_models shows it once it is added; call add_model again with the same arguments to hear what was found.`,
          ),
      },
      async run({ gateway, model, limits, price }) {
        const added = await changes.add(
          { gateway, model },
          { ...(limits ? { limits } : {}), ...(price ? { price } : {}) },
        )
        return ok(foundText(added.model, added.untried))
      },
    }),
    defineTool({
      name: "remove_model",
      title: "Remove a model",
      description: `Take a model out of the ones sessions may use, also one that the service's variables name. ${LASTS} A session that uses it keeps its conversation, but not the model: a turn that is running stops at its next step, and the session says to choose another. The default cannot be removed: set another first. add_model brings a model back.`,
      input: z.object({
        id: modelId.describe("The model's id, as list_models shows it."),
      }),
      annotations: annotationsFor({ write: true, destructive: true }),
      async run({ id }) {
        await changes.remove(id)
        return ok(
          `${id} is out of the list. A session that uses it keeps its conversation and is told to choose another model.`,
        )
      },
    }),
    defineTool({
      name: "set_default_model",
      title: "Set the default model",
      description: `Choose the model of sessions that name none: new ones, and from their next step the running ones that never chose a model. It wins over DEFAULT_MODEL. ${LASTS}`,
      input: z.object({
        id: modelId.describe(
          "The model's id, as list_models shows it; add_model adds one.",
        ),
      }),
      annotations: annotationsFor({ write: true, idempotent: true }),
      async run({ id }) {
        await changes.setDefault(id)
        return ok(`${id} is the default.`)
      },
    }),
    defineTool({
      name: "reset_models",
      title: "Go back to the variables' models",
      description:
        "Drop every change made with add_model, remove_model and set_default_model: the models are those of the service's variables (MODELS, DEFAULT_MODEL and the rest) alone again, at once. list_models's note says what the changes are. A session that uses a model this takes away keeps its conversation and is told to choose another.",
      input: z.object({}),
      annotations: annotationsFor({
        write: true,
        destructive: true,
        idempotent: true,
      }),
      async run() {
        await changes.reset()
        return ok(
          `The models are those of the service's variables alone; the default is ${changes.defaultModel}.`,
        )
      },
    }),
  ]
}
