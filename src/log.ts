import { redact } from "@kaperkunde/agent-sessions"

/**
 * The one logger. It writes one JSON line per event to standard error: an
 * event name and a few fields the caller picks (a tool, a status, a
 * duration). It never takes a request or response body or a session's
 * text, and every string field passes `redact` first, so a token that
 * slips into a field is masked before it is written.
 */

export type LogFields = Record<string, string | number | boolean | undefined>

export type Logger = {
  info(event: string, fields?: LogFields): void
  warn(event: string, fields?: LogFields): void
  error(event: string, fields?: LogFields): void
}

/** Where lines go; standard error unless a test hands its own. */
export type Sink = (line: string) => void

export function createLogger(
  sink: Sink = (line) => process.stderr.write(`${line}\n`),
): Logger {
  function write(level: string, event: string, fields: LogFields = {}) {
    const line: Record<string, string | number | boolean> = {
      time: new Date().toISOString(),
      level,
      event,
    }
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) continue
      line[key] = typeof value === "string" ? redact(value) : value
    }
    sink(JSON.stringify(line))
  }
  return {
    info: (event, fields) => write("info", event, fields),
    warn: (event, fields) => write("warn", event, fields),
    error: (event, fields) => write("error", event, fields),
  }
}
