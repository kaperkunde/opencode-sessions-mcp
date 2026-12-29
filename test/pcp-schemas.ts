/**
 * Input schemas of the shape PCP's entry tools publish (execute_write,
 * search): a plain object with a top-level `allOf` of `not`, `anyOf` of
 * required, and `if`/`then`.
 */

const string = { type: "string" }

export const ENTRY_SCHEMA = {
  type: "object",
  properties: {
    call_handle: string,
    tool: string,
    arguments: { type: "object", additionalProperties: {} },
    rerun: { type: "boolean" },
    reason: string,
  },
  allOf: [
    { not: { required: ["call_handle", "tool"] } },
    { anyOf: [{ required: ["call_handle"] }, { required: ["tool"] }] },
    {
      if: { properties: { rerun: { const: true } }, required: ["rerun"] },
      then: { required: ["reason"] },
    },
  ],
  additionalProperties: false,
}

export const SEARCH_SCHEMA = {
  type: "object",
  properties: {
    query: string,
    ref: string,
    searches: {
      type: "array",
      items: {
        type: "object",
        properties: { query: string, ref: string },
        allOf: [{ anyOf: [{ required: ["query"] }, { required: ["ref"] }] }],
      },
    },
  },
  allOf: [
    { if: { required: ["ref"] }, then: { maxProperties: 1 } },
    { if: { required: ["searches"] }, then: { maxProperties: 1 } },
  ],
  additionalProperties: false,
}
