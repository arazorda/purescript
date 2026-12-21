// Compiler protocol: node --experimental-import-meta-resolve -- worker.ts --stdio [--cache-dir DIR]
// With --cache-dir, batch responses include cache: "hit" or "miss". Editor
// queries and standalone checks always bypass the disk cache.
// One JSON object per UTF-8 line, with a response in the same order. The
// one-shot CLI also accepts a single (possibly multi-line) request to EOF.
//
// Editor requests use { directory, symbols: { specifier, prefix?, identifier?, limit? } }
// and get { symbols: [...] } or { error: string } from the same project.
// Each UTF-8 compiler request has imports, calls or both:
//   { directory: string,
//     imports?: [{ specifier, name, args: Primitive[], result: Primitive }],
//     calls?: [{ specifier, name, args: Arg[] }],
//     references?: boolean }
//   Arg = Primitive | { literal: boolean | string | number } | { record: { [key]: Arg } }
// With "references": true, a call may instead be { receiver: i, name, args },
// a method of the result of earlier call i, and an Arg may also be { ref: i },
// the result of earlier call i, or { invoke: i }, the effect of earlier call i,
// run once when the enclosing call runs. Each i is smaller than the index of
// the call that uses it. A top-level Arg may also be a PureScript function,
//   { callback: { args: ("String" | "Number" | "Boolean" | null)[],
//                 result: "String" | "Number" | "Int" | "Boolean" | "Unit" | { param: i },
//                 effect: boolean } }
// where null is an input inferred from the library's callback type, and the
// success response then adds callbacks: [{ index, arg, args }] with the
// inputs of every callback.
// stdout, one JSON object, exit code 0:
//   { js: string }                                   all imports check
//   { js: string, results: Result[] }                with calls, one per call
//   { errors: [{ index: number, message: string }] } contract failures
//   Result = "String" | "Number" | "Boolean" | { promise: Result } | { union: [Result, Result] }
//          | { record: { [field]: Result } } | { opaque: i }   (with references)
// A direct void or Promise<void> result in reference mode becomes "Unit"
// or { promise: "Unit" }. Both adapters discard the runtime return value.
//   { opaque: i } only describes call i's own result, never a nested value.
// Errors carry kind: "import" | "call" only when a request has both arrays.
// Call i is exported as $npmCall<i>: the receiver if any, then one curried
// parameter per argument, then a thunk that makes the call.
// A malformed request or an internal failure exits nonzero with a message on
// stderr and nothing on stdout.
import { resolve } from "node:path"
import { createInterface } from "node:readline"
import { NpmProject } from "./project.ts"
import { BatchCache } from "./cache.ts"
import { lookupSymbols, maximumLimit, type SymbolQuery } from "./symbols.ts"
import { text } from "node:stream/consumers"
import { checkBatch, type Arg, type BatchRequest, type CallRequest, type Callback, type ImportRequest } from "./checker.ts"

class MalformedRequest extends Error {}

function fail(path: string, expected: string): never {
  throw new MalformedRequest(`Malformed request: expected ${path} to be ${expected}`)
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function string(value: unknown, path: string): string {
  return typeof value === "string" ? value : fail(path, "a string")
}

// The calls a reference may name: earlier ones, in a request with references.
interface Scope {
  references: boolean
  index: number
}

function earlier(value: unknown, path: string, scope: Scope): number {
  if (!scope.references) fail(path, `absent without "references": true`)
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value >= scope.index) {
    fail(path, `the index of an earlier call, below ${scope.index}`)
  }
  return value
}

// A callback's shape. Its type names are checked against the library later,
// so an unsupported name such as "Int" for an input is a contract error.
function callback(value: unknown, path: string): Callback {
  if (!isObject(value)) fail(path, "an object")
  if (!Array.isArray(value.args)) fail(`${path}.args`, "an array")
  const args = value.args.map((input: unknown, j) => input === null ? null : string(input, `${path}.args[${j}]`))
  const { result, effect } = value
  if (typeof effect !== "boolean") fail(`${path}.effect`, "a boolean")
  if (typeof result === "string") return { args, result, effect }
  if (isObject(result) && Object.keys(result).length === 1 &&
    typeof result.param === "number" && Number.isInteger(result.param)) {
    return { args, result: { param: result.param }, effect }
  }
  return fail(`${path}.result`, "a type name or {param: i}")
}

function arg(value: unknown, path: string, scope: Scope, topLevel = true): Arg {
  if (typeof value === "string") return value
  if (isObject(value)) {
    const keys = Object.keys(value)
    if (keys.length === 1 && keys[0] === "callback") {
      if (!scope.references) fail(path, `absent without "references": true`)
      if (!topLevel) fail(path, "a top-level argument, not a record field, to be a callback")
      return { callback: callback(value.callback, `${path}.callback`) }
    }
    if (keys.length === 1 && keys[0] === "ref") return { ref: earlier(value.ref, `${path}.ref`, scope) }
    if (keys.length === 1 && keys[0] === "invoke") return { invoke: earlier(value.invoke, `${path}.invoke`, scope) }
    if (keys.length === 1 && keys[0] === "literal") {
      const { literal } = value
      if (typeof literal === "boolean" || typeof literal === "string" || typeof literal === "number") {
        return { literal }
      }
      fail(`${path}.literal`, "a boolean, string or number")
    }
    if (keys.length === 1 && keys[0] === "record") {
      if (!isObject(value.record)) fail(`${path}.record`, "an object")
      return {
        record: Object.fromEntries(Object.entries(value.record).map(([key, field]) =>
          [key, arg(field, `${path}.record[${JSON.stringify(key)}]`, scope, false)])),
      }
    }
  }
  return fail(path, scope.references
    ? "a type name, {literal}, {record}, {ref}, {invoke} or {callback}"
    : "a type name, {literal} or {record}")
}

function list<T>(value: unknown, path: string, item: (entry: Record<string, unknown>, at: string, index: number) => T): T[] {
  if (!Array.isArray(value)) fail(path, "an array")
  return value.map((entry: unknown, i) => {
    const at = `${path}[${i}]`
    if (!isObject(entry)) fail(at, "an object")
    if (!Array.isArray(entry.args)) fail(`${at}.args`, "an array")
    return item(entry, at, i)
  })
}

function parseSymbols(value: unknown): SymbolQuery {
  if (!isObject(value)) fail("symbols", "an object")
  const specifier = string(value.specifier, "symbols.specifier")
  if (!specifier) fail("symbols.specifier", "a non-empty string")
  const query: SymbolQuery = { specifier }
  if (value.prefix !== undefined) query.prefix = string(value.prefix, "symbols.prefix")
  if (value.identifier !== undefined) {
    if (query.prefix !== undefined) fail("symbols", "only one of prefix or identifier")
    query.identifier = string(value.identifier, "symbols.identifier")
  }
  if (value.limit !== undefined) {
    if (typeof value.limit !== "number" || !Number.isInteger(value.limit) || value.limit < 1 || value.limit > maximumLimit) {
      fail("symbols.limit", "an integer between 1 and " + maximumLimit)
    }
    query.limit = value.limit
  }
  return query
}

type Request = { directory: string } & (BatchRequest | { symbols: SymbolQuery })

export function parseRequest(input: string): Request {
  let request: unknown
  try {
    request = JSON.parse(input)
  } catch (error) {
    throw new MalformedRequest(`Malformed request: ${(error as Error).message}`)
  }
  if (!isObject(request)) fail("the request", "an object")
  const directory = string(request.directory, "directory")
  if (!directory) fail("directory", "a non-empty path")
  if (request.symbols !== undefined) {
    if ("calls" in request || "imports" in request || "references" in request) fail("symbols", "a separate request")
    return { directory: resolve(directory), symbols: parseSymbols(request.symbols) }
  }
  if (request.imports === undefined && request.calls === undefined) fail("imports or calls", "present")
  if (request.references !== undefined && typeof request.references !== "boolean") fail("references", "a boolean")
  const references = request.references === true
  const parsed: BatchRequest & { directory: string } = { directory: resolve(directory) }
  if (references) parsed.references = true
  if (request.imports !== undefined) {
    parsed.imports = list(request.imports, "imports", (entry, at): ImportRequest => ({
      specifier: string(entry.specifier, `${at}.specifier`),
      name: string(entry.name, `${at}.name`),
      args: (entry.args as unknown[]).map((type, j) => string(type, `${at}.args[${j}]`)),
      result: string(entry.result, `${at}.result`),
    }))
  }
  if (request.calls !== undefined) {
    parsed.calls = list(request.calls, "calls", (entry, at, index): CallRequest => {
      const scope = { references, index }
      const name = string(entry.name, `${at}.name`)
      const args = (entry.args as unknown[]).map((value, j) => arg(value, `${at}.args[${j}]`, scope))
      if (entry.receiver === undefined) return { specifier: string(entry.specifier, `${at}.specifier`), name, args }
      if (entry.specifier !== undefined) fail(at, "a receiver or a specifier, not both")
      return { receiver: earlier(entry.receiver, `${at}.receiver`, scope), name, args }
    })
  }
  return parsed
}

function respond(input: string, project: NpmProject, cache?: BatchCache) {
  const { directory, ...request } = parseRequest(input)
  const response = "symbols" in request
    ? lookupSymbols(project, directory, request.symbols)
    : cache ? cache.check(directory, request, project) : checkBatch(directory, request, project)
  process.stdout.write(JSON.stringify(response) + "\n")
}

try {
  const project = new NpmProject()
  if (process.argv[2] === "--stdio") {
    // Only the compiler can opt in. Never accept a cache path from a query.
    const cache = process.argv[3] === "--cache-dir" && process.argv[4]
      ? new BatchCache(resolve(process.argv[4])) : undefined
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
    for await (const line of lines) respond(line, project, cache)
  } else {
    respond(await text(process.stdin), project)
  }
} catch (error) {
  process.stderr.write(`${error instanceof MalformedRequest ? error.message : (error as Error).stack ?? error}\n`)
  process.exitCode = error instanceof MalformedRequest ? 2 : 1
}
