// Batch protocol for the compiler: `node worker.ts` once per module.
//
// stdin, read to EOF, one UTF-8 JSON object with imports, calls or both:
//   { directory: string,
//     imports?: [{ specifier, name, args: Primitive[], result: Primitive }],
//     calls?: [{ specifier, name, args: Arg[] }],
//     references?: boolean }
//   Arg = Primitive | { literal: boolean | string | number } | { record: { [key]: Arg } }
// With "references": true, a call may instead be { receiver: i, name, args },
// a method of the result of earlier call i, and an Arg may also be { ref: i },
// the result of earlier call i, or { invoke: i }, the effect of earlier call i,
// run once when the enclosing call runs. Each i is smaller than the index of
// the call that uses it.
// stdout, one JSON object, exit code 0:
//   { js: string }                                   all imports check
//   { js: string, results: Result[] }                with calls, one per call
//   { errors: [{ index: number, message: string }] } contract failures
//   Result = "String" | "Number" | "Boolean" | { promise: Result } | { union: [Result, Result] }
//          | { record: { [field]: Result } } | { opaque: i }   (with references)
//   { opaque: i } only describes call i's own result, never a nested value.
// Errors carry kind: "import" | "call" only when a request has both arrays.
// Call i is exported as $npmCall<i>: the receiver if any, then one curried
// parameter per argument, then a thunk that makes the call.
// A malformed request or an internal failure exits nonzero with a message on
// stderr and nothing on stdout.
import { resolve } from "node:path"
import { text } from "node:stream/consumers"
import { checkBatch, type Arg, type BatchRequest, type CallRequest, type ImportRequest } from "./checker.ts"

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

function arg(value: unknown, path: string, scope: Scope): Arg {
  if (typeof value === "string") return value
  if (isObject(value)) {
    const keys = Object.keys(value)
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
          [key, arg(field, `${path}.record[${JSON.stringify(key)}]`, scope)])),
      }
    }
  }
  return fail(path, scope.references
    ? "a type name, {literal}, {record}, {ref} or {invoke}"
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

export function parseRequest(input: string): BatchRequest & { directory: string } {
  let request: unknown
  try {
    request = JSON.parse(input)
  } catch (error) {
    throw new MalformedRequest(`Malformed request: ${(error as Error).message}`)
  }
  if (!isObject(request)) fail("the request", "an object")
  const directory = string(request.directory, "directory")
  if (!directory) fail("directory", "a non-empty path")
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

try {
  const { directory, ...request } = parseRequest(await text(process.stdin))
  process.stdout.write(JSON.stringify(checkBatch(directory, request)) + "\n")
} catch (error) {
  process.stderr.write(`${error instanceof MalformedRequest ? error.message : (error as Error).stack ?? error}\n`)
  process.exitCode = error instanceof MalformedRequest ? 2 : 1
}
