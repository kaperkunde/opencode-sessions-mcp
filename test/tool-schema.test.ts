import { Readable } from "node:stream"
import { describe, expect, it } from "vitest"

import { jsonToolList, sseToolList } from "../src/opencode/tool-list.ts"
import { plainObject, plainTools } from "../src/opencode/tool-schema.ts"
import { ENTRY_SCHEMA, SEARCH_SCHEMA } from "./pcp-schemas.ts"

const through = async (
  stream: ReturnType<typeof sseToolList>,
  chunks: (string | Buffer)[],
) => {
  const out: Buffer[] = []
  for await (const chunk of Readable.from(
    chunks.map((c) => Buffer.from(c)),
    { objectMode: false },
  ).pipe(stream))
    out.push(chunk as Buffer)
  return Buffer.concat(out).toString("utf8")
}

describe("a tool's schema as a plain object", () => {
  it("keeps the properties and says what execute's allOf asked", () => {
    const { schema, notes } = plainObject(ENTRY_SCHEMA)!
    expect(schema).toEqual({
      type: "object",
      properties: ENTRY_SCHEMA.properties,
      additionalProperties: false,
    })
    expect(notes).toEqual([
      "Do not give both call_handle and tool.",
      "Give at least one of call_handle or tool.",
      "If rerun is true, also give reason.",
    ])
  })

  it("says search's conditions", () => {
    expect(plainObject(SEARCH_SCHEMA)!.notes).toEqual([
      "If ref is given, give no other argument.",
      "If searches is given, give no other argument.",
    ])
  })

  it("requires only what holds in every case", () => {
    const string = { type: "string" }
    const { schema } = plainObject({
      type: "object",
      properties: { op: string },
      required: ["op"],
      allOf: [
        { properties: { a: string }, required: ["a"] },
        {
          if: { required: ["op"] },
          then: { properties: { t: string }, required: ["t"] },
        },
        {
          if: { required: ["op"] },
          then: { required: ["both"] },
          else: { required: ["both"] },
        },
      ],
      anyOf: [
        { properties: { b: string, c: string }, required: ["b", "c"] },
        { properties: { b: { type: "number" } }, required: ["b"] },
      ],
      not: { required: ["n"] },
    })!
    expect(schema).toEqual({
      type: "object",
      required: ["op", "a", "both", "b"],
      properties: {
        op: string,
        a: string,
        t: string,
        b: { anyOf: [string, { type: "number" }] },
        c: string,
      },
    })
  })

  it("merges a root that is only alternatives, and adds a missing type", () => {
    expect(
      plainObject({
        oneOf: [
          { type: "object", required: ["x"] },
          { type: "object", required: ["y"] },
        ],
      }),
    ).toEqual({
      schema: { type: "object" },
      notes: ["Give exactly one of x or y."],
    })
    expect(plainObject({ properties: {} })!.schema).toEqual({
      type: "object",
      properties: {},
    })
  })

  it("leaves a plain object, and what is inside properties, alone", () => {
    const schema = {
      type: "object",
      properties: { searches: { type: "array", items: { anyOf: [{}] } } },
    }
    expect(plainObject(schema)).toBeNull()
    expect(
      plainTools({ result: { tools: [{ inputSchema: schema }] } }),
    ).toBeNull()
    expect(plainTools({ result: { content: [] } })).toBeNull()
  })
})

const list = {
  jsonrpc: "2.0",
  id: 1,
  result: {
    tools: [
      {
        name: "execute_write",
        description: "Run.",
        inputSchema: ENTRY_SCHEMA,
      },
    ],
    nextCursor: "2",
  },
}

const check = (json: string) => {
  const out = JSON.parse(json) as typeof list
  expect(out.result.nextCursor).toBe("2")
  expect(out.result.tools[0]!.inputSchema).not.toHaveProperty("allOf")
  expect(out.result.tools[0]!.description).toBe(
    "Run.\n\nDo not give both call_handle and tool. Give at least one of call_handle or tool. If rerun is true, also give reason.",
  )
}

describe("a tools/list answer on its way through", () => {
  it("rewrites a JSON body that comes in pieces", async () => {
    const text = JSON.stringify(list)
    check(await through(jsonToolList(), [text.slice(0, 20), text.slice(20)]))
  })

  it("passes a body that is no list byte for byte", async () => {
    const body = '{ "id": 1,  "result": {} }'
    expect(await through(jsonToolList(), [body])).toBe(body)
    expect(await through(jsonToolList(), ["not json"])).toBe("not json")
  })

  it.each(["\n", "\r\n"])(
    "rewrites the list's event only, lines ended %j, cut anywhere",
    async (nl) => {
      const other = [
        ": ping",
        "",
        "id: 3",
        'data: {"method":"x","é":1}',
        "",
        "",
      ]
      const event = [
        "event: message",
        "id: 4",
        `data: ${JSON.stringify(list)}`,
        "",
        "",
      ]
      const bytes = Buffer.from(other.join(nl) + event.join(nl))
      for (const size of [1, 7, bytes.length]) {
        const chunks: Buffer[] = []
        for (let i = 0; i < bytes.length; i += size)
          chunks.push(bytes.subarray(i, i + size))
        const out = await through(sseToolList(), chunks)
        expect(out.startsWith(other.join(nl))).toBe(true)
        const rest = out.slice(other.join(nl).length).split(/\r\n|\n/)
        const data = rest.find((line) => line.startsWith("data: "))!
        check(data.slice(6))
        expect(rest).toContain("id: 4")
        expect(rest).toContain("event: message")
      }
    },
  )
})
