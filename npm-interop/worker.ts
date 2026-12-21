// One JSON request per line with --stdio. Without it, read a single request
// to EOF. Only the compiler can enable the disk cache, via --cache-dir.
// See BatchRequest, CallBatchResult and SymbolQuery for the wire format.
import { channel } from "node:diagnostics_channel"
import { resolve } from "node:path"
import { createInterface } from "node:readline"
import { text } from "node:stream/consumers"
import { BatchCache } from "./cache.ts"
import { checkBatch, type BatchRequest, type JSPrimitive, type Primitive } from "./checker.ts"
import { NpmProject } from "./project.ts"
import { lookupSymbols, maximumLimit, type SymbolQuery } from "./symbols.ts"

class MalformedRequest extends Error {}

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const plain = (value: unknown): value is JSPrimitive =>
  value === "String" || value === "Number" || value === "Boolean"
const primitive = (value: unknown): value is Primitive => value === "Int" || plain(value)

// These indices appear in generated source and must name preceding calls.
const index = (value: unknown, before: number) =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value < before

function argument(value: unknown, before: number, callback: boolean): boolean {
  if (!object(value)) return primitive(value)
  if (Object.keys(value).length !== 1) return false
  const { literal, record, ref, invoke } = value
  if (object(record)) return Object.values(record).every(v => argument(v, before, false))
  if (callback && object(value.callback)) {
    const { args, result, effect } = value.callback
    return typeof effect === "boolean" && Array.isArray(args) && args.every(x => x === null || plain(x))
      && (primitive(result) || result === "Unit" || (object(result) && index(result.param, args.length)))
  }
  return typeof literal === "string" || typeof literal === "boolean" || Number.isFinite(literal)
    || index(ref, before) || index(invoke, before)
}

function batch(input: Record<string, unknown>): input is Record<string, unknown> & BatchRequest {
  const { imports, calls, references } = input
  if (imports === undefined && calls === undefined) return false
  if (imports !== undefined && !(Array.isArray(imports) && imports.every((item: unknown) =>
    object(item) && typeof item.name === "string" && typeof item.specifier === "string"
    && Array.isArray(item.args) && item.args.every(primitive) && plain(item.result)))) return false
  if (references !== undefined && typeof references !== "boolean") return false
  return calls === undefined || (Array.isArray(calls) && calls.every((item: unknown, i) => {
    if (!object(item) || typeof item.name !== "string" || !Array.isArray(item.args)) return false
    const before = references ? i : 0
    const valid = item.receiver === undefined ? typeof item.specifier === "string"
      : item.specifier === undefined && index(item.receiver, before)
    return valid && item.args.every((arg: unknown) => argument(arg, before, !!references))
  }))
}

function symbols(query: unknown): query is SymbolQuery {
  if (!object(query)) return false
  const { specifier, prefix, identifier, limit } = query
  return typeof specifier === "string" && !!specifier
    && (limit === undefined || (typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= maximumLimit))
    && (identifier === undefined ? prefix === undefined || typeof prefix === "string"
      : prefix === undefined && typeof identifier === "string")
}

const checks = channel("purs.npm.check")

function respond(input: string, project: NpmProject, cache?: BatchCache) {
  let value: unknown
  try {
    value = JSON.parse(input)
  } catch {
    throw new MalformedRequest("expected JSON")
  }
  if (!object(value) || typeof value.directory !== "string" || !value.directory) {
    throw new MalformedRequest("expected a directory")
  }
  const { directory, ...request } = value
  const output = resolve(directory)
  if ("symbols" in request) {
    if ("calls" in request || "imports" in request || "references" in request || !symbols(request.symbols)) {
      throw new MalformedRequest("invalid symbols query")
    }
    return lookupSymbols(project, output, request.symbols)
  }
  if (!batch(request)) throw new MalformedRequest("invalid import or call")
  const start = performance.now()
  const response = cache ? cache.check(output, request, project) : checkBatch(output, request, project)
  if (checks.hasSubscribers) checks.publish({ directory: output, request, response, ms: performance.now() - start })
  return response
}

try {
  const project = new NpmProject()
  const send = (line: string, cache?: BatchCache) =>
    process.stdout.write(JSON.stringify(respond(line, project, cache)) + "\n")
  if (process.argv[2] === "--stdio") {
    // Only the compiler can opt in. Never accept a cache path from a query.
    const cache = process.argv[3] === "--cache-dir" && process.argv[4]
      ? new BatchCache(resolve(process.argv[4])) : undefined
    for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) send(line, cache)
  } else {
    send(await text(process.stdin))
  }
} catch (error) {
  if (error instanceof MalformedRequest) {
    console.error("Malformed request:", error.message)
    process.exitCode = 2
  } else {
    console.error(error)
    process.exitCode = 1
  }
}
