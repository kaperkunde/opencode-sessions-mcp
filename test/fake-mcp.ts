/**
 * A fake streamable HTTP MCP server, standing in for PCP: `initialize`,
 * `tools/list` (PCP's tool names) and `tools/call`, over POST; a GET stream
 * that says nothing; DELETE. A call of `slow` answers as a stream whose
 * result waits for `release()`; the method `redirect` answers a redirect.
 */
import { createServer, type IncomingHttpHeaders } from "node:http"
import type { AddressInfo } from "node:net"

import { ENTRY_SCHEMA, SEARCH_SCHEMA } from "./pcp-schemas.ts"

export interface McpRequest {
  method: string
  path: string
  headers: IncomingHttpHeaders
  body: Record<string, unknown>
}

export interface FakeMcp {
  url: string
  requests: McpRequest[]
  release(): void
  close(): Promise<void>
}

export const PCP_TOOLS = [
  "search",
  "execute_read",
  "execute_write",
  "execute_destructive",
  "run_read",
  "run_write",
  "run_destructive",
  "import_file",
]

export async function startFakeMcp(options: {
  token: string
}): Promise<FakeMcp> {
  const requests: McpRequest[] = []
  const held: (() => void)[] = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const raw = Buffer.concat(chunks).toString("utf8")
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
    requests.push({
      method: req.method!,
      path: req.url!,
      headers: req.headers,
      body,
    })
    if (req.headers.authorization !== `Bearer ${options.token}`) {
      res.writeHead(401).end("no")
      return
    }
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.flushHeaders()
      return
    }
    if (req.method === "DELETE") {
      res.writeHead(200).end()
      return
    }
    if (body.method === "redirect") {
      res.writeHead(307, { location: "/elsewhere" }).end()
      return
    }
    if (body.id === undefined) {
      res.writeHead(202).end()
      return
    }
    const params = (body.params ?? {}) as Record<string, unknown>
    const reply = (value: object) =>
      JSON.stringify({ jsonrpc: "2.0", id: body.id, ...value })
    let answer: object = { result: {} }
    if (body.method === "initialize")
      answer = {
        result: {
          protocolVersion: params.protocolVersion ?? "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "fake-pcp", version: "1" },
        },
      }
    else if (body.method === "tools/list")
      answer = {
        result: {
          tools: PCP_TOOLS.map((name) => ({
            name,
            description: name,
            inputSchema:
              name === "search"
                ? SEARCH_SCHEMA
                : name.startsWith("execute_")
                  ? ENTRY_SCHEMA
                  : { type: "object", properties: {} },
          })),
        },
      }
    else if (body.method === "tools/call")
      answer = {
        result: {
          content: [{ type: "text", text: `ran ${String(params.name)}` }],
        },
      }
    else if (body.method !== "ping")
      answer = { error: { code: -32601, message: "Method not found" } }
    const headers = {
      "mcp-session-id": "session-1",
      "mcp-protocol-version": "2025-11-25",
      "set-cookie": "s=1",
    }
    if (params.name === "slow") {
      res.writeHead(200, {
        ...headers,
        "content-type": "text/event-stream",
      })
      res.write(": working\n\n")
      held.push(() => res.end(`event: message\ndata: ${reply(answer)}\n\n`))
      return
    }
    res.writeHead(200, { ...headers, "content-type": "application/json" })
    res.end(reply(answer))
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    requests,
    release: () => held.splice(0).forEach((end) => end()),
    close: () =>
      new Promise((r) => {
        server.closeAllConnections()
        server.close(() => r())
      }),
  }
}
