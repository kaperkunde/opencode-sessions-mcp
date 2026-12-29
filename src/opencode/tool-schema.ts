/**
 * Some model APIs take a tool's input schema only as a plain object: they
 * refuse `allOf`, `anyOf` or `oneOf` at its top level (Anthropic's answer
 * is a 400 for the whole request, so the session's turn fails). PCP's entry
 * tools have a top-level `allOf`. This rewrites a `tools/list` answer so
 * that each such schema is one object: the parts' properties merged,
 * `required` kept only where it holds in every case, and what is dropped
 * said in the tool's description. The MCP server still checks the arguments
 * itself. Schemas inside properties are left as they are.
 */

type Json = Record<string, unknown>

const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v)

const COMBINATORS = ["allOf", "anyOf", "oneOf"] as const
/** Dropped from the top level, and said in words instead. */
const DROPPED = [...COMBINATORS, "not", "if", "then", "else"] as const
const MAX_QUOTED = 600

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : []

const list = (names: string[], joiner: "and" | "or") =>
  names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} ${joiner} ${names.at(-1)}`

/** The schema's only keys are these. */
const only = (v: unknown, ...keys: string[]): v is Json =>
  isObject(v) && Object.keys(v).every((key) => keys.includes(key))

/** What a schema asks, when it is no more than "these are given (with these values)". */
function condition(schema: unknown): string | null {
  if (!only(schema, "required", "properties")) return null
  const required = strings(schema.required)
  const properties = isObject(schema.properties) ? schema.properties : {}
  const said = required.map((name) => {
    const property = properties[name]
    return only(property, "const")
      ? `${name} is ${JSON.stringify(property.const)}`
      : `${name} is given`
  })
  if (
    !said.length ||
    Object.keys(properties).some((name) => !required.includes(name))
  )
    return null
  return list(said, "and")
}

/** Each branch is only `{required: [...]}`: their names. */
function requiredOnly(branches: unknown): string[] | null {
  if (!Array.isArray(branches) || !branches.length) return null
  const plain = (b: unknown) =>
    only(b, "required", "type") && strings(b.required).length > 0
  if (!branches.every(plain)) return null
  return branches.map((b) => list(strings((b as Json).required), "and"))
}

/** One constraint in a sentence, or quoted as it is. */
function sentence(constraint: Json): string {
  const keys = Object.keys(constraint).join()
  if (keys === "not" && only(constraint.not, "required")) {
    const names = strings(constraint.not.required)
    if (names.length === 2) return `Do not give both ${list(names, "and")}.`
    if (names.length) return `Do not give ${list(names, "and")} together.`
  }
  if (keys === "anyOf" || keys === "oneOf") {
    const names = requiredOnly(constraint[keys])
    if (names)
      return `Give ${keys === "anyOf" ? "at least" : "exactly"} one of ${list(names, "or")}.`
  }
  if (keys === "if,then") {
    const when = condition(constraint.if)
    const then = constraint.then
    if (when && only(then, "required") && strings(then.required).length)
      return `If ${when}, also give ${list(strings(then.required), "and")}.`
    if (when && only(then, "maxProperties") && then.maxProperties === 1)
      return `If ${when}, give no other argument.`
  }
  const quoted = JSON.stringify(constraint)
  return `The arguments must also match ${quoted.length > MAX_QUOTED ? `${quoted.slice(0, MAX_QUOTED)}…` : quoted}.`
}

/** What one schema (and its parts) always requires, and its properties. */
function parts(schema: unknown): { required: Set<string>; properties: Json[] } {
  if (!isObject(schema)) return { required: new Set(), properties: [] }
  const required = new Set(strings(schema.required))
  const properties = isObject(schema.properties) ? [schema.properties] : []
  const add = (branch: ReturnType<typeof parts>) => {
    properties.push(...branch.properties)
    return branch.required
  }
  // All of these hold.
  for (const branch of Array.isArray(schema.allOf) ? schema.allOf : [])
    for (const name of add(parts(branch))) required.add(name)
  // One of these holds: only what every one requires.
  const every = (branches: Set<string>[]) => {
    for (const name of branches[0] ?? [])
      if (branches.every((b) => b.has(name))) required.add(name)
  }
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = schema[key]
    if (Array.isArray(branches)) every(branches.map((b) => add(parts(b))))
  }
  const then = schema.then === undefined ? null : add(parts(schema.then))
  const other = schema.else === undefined ? null : add(parts(schema.else))
  if (schema.if !== undefined && then && other) every([then, other])
  return { required, properties }
}

/** The schema as a plain object, and the sentences for what it lost. */
export function plainObject(schema: unknown): {
  schema: Json
  notes: string[]
} | null {
  if (!isObject(schema)) return { schema: { type: "object" }, notes: [] }
  if (!DROPPED.some((key) => key in schema))
    return schema.type === "object"
      ? null
      : { schema: { ...schema, type: "object" }, notes: [] }

  const out: Json = Object.fromEntries(
    Object.entries(schema).filter(
      ([key]) => !(DROPPED as readonly string[]).includes(key),
    ),
  )
  out.type = "object"

  const found = parts(schema)
  const properties: Json = {}
  // The schema's own definition of a property comes first and wins; branches
  // that define one it does not have are all allowed.
  const own = isObject(schema.properties) ? schema.properties : {}
  for (const branch of found.properties)
    for (const [name, value] of Object.entries(branch)) {
      if (Object.hasOwn(own, name)) properties[name] = own[name]
      else if (!Object.hasOwn(properties, name)) properties[name] = value
      else {
        const before = properties[name]
        const options =
          only(before, "anyOf") && Array.isArray(before.anyOf)
            ? before.anyOf
            : [before]
        if (!options.some((o) => JSON.stringify(o) === JSON.stringify(value)))
          properties[name] = { anyOf: [...options, value] }
      }
    }
  if (found.properties.length) out.properties = properties
  if (found.required.size) out.required = [...found.required]

  const constraints: Json[] = []
  const collect = (node: Json) => {
    for (const branch of Array.isArray(node.allOf) ? node.allOf : [])
      if (isObject(branch)) {
        if (DROPPED.some((key) => key in branch)) constraints.push(branch)
        // A plain part is merged above; what it requires is in `required`.
      }
    for (const key of ["anyOf", "oneOf", "not"] as const)
      if (key in node) constraints.push({ [key]: node[key] })
    if ("if" in node)
      constraints.push({
        if: node.if,
        ...("then" in node ? { then: node.then } : {}),
        ...("else" in node ? { else: node.else } : {}),
      })
  }
  collect(schema)
  return { schema: out, notes: constraints.map(sentence) }
}

/**
 * A JSON-RPC message (or batch) with every `tools/list` result's schemas
 * made plain; null when there is nothing to change.
 */
export function plainTools(message: unknown): unknown | null {
  if (Array.isArray(message)) {
    const out = message.map(plainTools)
    return out.some((m) => m !== null)
      ? out.map((m, i) => m ?? (message[i] as unknown))
      : null
  }
  if (!isObject(message) || !isObject(message.result)) return null
  const tools = message.result.tools
  if (!Array.isArray(tools)) return null
  let changed = false
  const out = tools.map((tool: unknown) => {
    if (!isObject(tool)) return tool
    const plain = plainObject(tool.inputSchema)
    if (!plain) return tool
    changed = true
    const description = [
      typeof tool.description === "string" ? tool.description : "",
      plain.notes.join(" "),
    ]
      .filter(Boolean)
      .join("\n\n")
    return {
      ...tool,
      inputSchema: plain.schema,
      ...(description ? { description } : {}),
    }
  })
  return changed
    ? { ...message, result: { ...message.result, tools: out } }
    : null
}
