import { Transform, type TransformCallback } from "node:stream"
import { StringDecoder } from "node:string_decoder"

import { plainTools } from "./tool-schema.ts"

/**
 * An MCP answer's `tools/list` result rewritten on its way through
 * (tool-schema.ts): a JSON body as a whole, a stream event by event. What
 * is not such a result goes on as it came.
 */

/** A list longer than this is passed on as it is. */
const MAX_LIST_BYTES = 8 * 1024 * 1024

function rewritten(json: string): string | null {
  try {
    const out = plainTools(JSON.parse(json))
    return out === null ? null : JSON.stringify(out)
  } catch {
    return null
  }
}

/** One server-sent event (with its blank line), its data rewritten if a list. */
function event(text: string): string {
  const lines = text.split(/\r\n|\r|\n/)
  const data = lines
    .filter((line) => line === "data" || line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, ""))
  const out = data.length ? rewritten(data.join("\n")) : null
  if (out === null) return text
  const rest = lines.filter(
    (line) => line !== "" && line !== "data" && !line.startsWith("data:"),
  )
  return `${[...rest, `data: ${out}`].join("\n")}\n\n`
}

/** Server-sent events, each passed on as soon as it is whole. */
export function sseToolList(): Transform {
  const decoder = new StringDecoder("utf8")
  let held = ""
  let tooLong = false
  // A blank line ends an event, whatever ends the lines.
  const END = /(\r\n|\n|\r(?!\n))(\r\n|\n|\r(?!$))/
  return new Transform({
    transform(chunk: Buffer, _encoding, done: TransformCallback) {
      held += decoder.write(chunk)
      for (;;) {
        const end = END.exec(held)
        if (!end) break
        const length = end.index + end[0].length
        const whole = held.slice(0, length)
        this.push(tooLong ? whole : event(whole))
        tooLong = false
        held = held.slice(length)
      }
      if (held.length > MAX_LIST_BYTES) {
        // Keep the end, where the blank line will show.
        this.push(held.slice(0, -4))
        held = held.slice(-4)
        tooLong = true
      }
      done()
    },
    flush(done: TransformCallback) {
      held += decoder.end()
      if (held) this.push(tooLong ? held : event(held))
      done()
    },
  })
}

/** A whole JSON body. */
export function jsonToolList(): Transform {
  const chunks: Buffer[] = []
  let size = 0
  let passing = false
  return new Transform({
    transform(chunk: Buffer, _encoding, done: TransformCallback) {
      if (passing) this.push(chunk)
      else {
        chunks.push(chunk)
        size += chunk.length
        if (size > MAX_LIST_BYTES) {
          passing = true
          for (const held of chunks.splice(0)) this.push(held)
        }
      }
      done()
    },
    flush(done: TransformCallback) {
      if (!passing) {
        const body = Buffer.concat(chunks)
        this.push(rewritten(body.toString("utf8")) ?? body)
      }
      done()
    },
  })
}
