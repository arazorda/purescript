// Batch protocol for the compiler: `node worker.ts` once per module.
//
// stdin, read to EOF, one UTF-8 JSON object with imports, calls or both:
//   { directory: string,
//     imports?: [{ specifier, name, args: Primitive[], result: Primitive }],
//     calls?: [{ specifier, name, args: Arg[] }] }
//   Arg = Primitive | { literal: boolean | string | number } | { record: { [key]: Arg } }
// stdout, one JSON object, exit code 0:
//   { js: string }                                   all imports check
//   { js: string, results: Result[] }                with calls, one per call
//   { errors: [{ index: number, message: string }] } contract failures
//   Result = "String" | "Number" | "Boolean" | { promise: Result } | { union: [Result, Result] }
// Errors carry kind: "import" | "call" only when a request has both arrays.
// Call i is exported as $npmCall<i>: one curried parameter per argument, then
// a thunk that makes the call.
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

function arg(value: unknown, path: string): Arg {
  if (typeof value === "string") return value
  if (isObject(value)) {
    const keys = Object.keys(value)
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
          [key, arg(field, `${path}.record[${JSON.stringify(key)}]`)])),
      }
    }
  }
  return fail(path, "a type name, {literal} or {record}")
}

function list<T>(value: unknown, path: string, item: (entry: Record<string, unknown>, at: string) => T): T[] {
  if (!Array.isArray(value)) fail(path, "an array")
  return value.map((entry: unknown, i) => {
    const at = `${path}[${i}]`
    if (!isObject(entry)) fail(at, "an object")
    if (!Array.isArray(entry.args)) fail(`${at}.args`, "an array")
    return item(entry, at)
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
  const parsed: BatchRequest & { directory: string } = { directory: resolve(directory) }
  if (request.imports !== undefined) {
    parsed.imports = list(request.imports, "imports", (entry, at): ImportRequest => ({
      specifier: string(entry.specifier, `${at}.specifier`),
      name: string(entry.name, `${at}.name`),
      args: (entry.args as unknown[]).map((type, j) => string(type, `${at}.args[${j}]`)),
      result: string(entry.result, `${at}.result`),
    }))
  }
  if (request.calls !== undefined) {
    parsed.calls = list(request.calls, "calls", (entry, at): CallRequest => ({
      specifier: string(entry.specifier, `${at}.specifier`),
      name: string(entry.name, `${at}.name`),
      args: (entry.args as unknown[]).map((value, j) => arg(value, `${at}.args[${j}]`)),
    }))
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
