// Persist only successful TypeScript batches. PureScript still infers the
// current arguments and rechecks the returned types before emitting code.
import { createHash, randomUUID } from "node:crypto"
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import ts from "typescript"
import { checkBatch, options, type BatchRequest, type CallBatchResult } from "./checker.ts"
import type { NpmProject } from "./project.ts"

type Success = Extract<CallBatchResult, { js: string }>
const maxBytes = 8 * 1024 * 1024

// Fingerprint the actual worker (including a custom entry point), checker
// and TypeScript implementation once per process. The version alone misses
// local edits to the checker or a patched compiler.
function toolchain(): string {
  const hash = createHash("sha256")
  const compiler = import.meta.resolve("typescript")
  hash.update(JSON.stringify([process.version, process.platform, process.arch, process.execArgv,
    process.env.NODE_OPTIONS, ts.version, compiler, import.meta.url, process.argv[1]]))
  for (const file of ["checker.ts", "worker.ts", "project.ts", "cache.ts"]) {
    hash.update(readFileSync(new URL(file, import.meta.url)))
  }
  hash.update(readFileSync(new URL(compiler)))
  if (process.argv[1]) hash.update(readFileSync(process.argv[1]))
  return hash.digest("hex")
}

// The checksum binds the dependency snapshot and complete response to this
// request. The cache, like other generated output, belongs to the local build.
function checksum(key: string, snapshot: unknown, response: Success): string {
  return createHash("sha256").update(key).update(JSON.stringify([snapshot, response])).digest("hex")
}

export class BatchCache {
  readonly #root: string
  readonly #toolchain?: string

  constructor(root: string) {
    this.#root = resolve(root)
    try {
      this.#toolchain = toolchain()
    } catch {
      // Type checking can continue without reuse when a script is unreadable.
    }
  }

  check(directory: string, request: BatchRequest, project: NpmProject): CallBatchResult & { cache: "hit" | "miss" } {
    const path = join(this.#root, basename(directory) + ".json")
    const eligible = this.#toolchain && dirname(directory) === dirname(this.#root)
    const key = JSON.stringify([this.#toolchain, options, directory, request])
    if (eligible) {
      const response = this.#read(path, key, project)
      if (response) return { ...response, cache: "hit" }
    }

    let program: ts.Program | undefined
    const result = checkBatch(directory, request, project, checked => { program = checked })
    if (eligible && program && "js" in result) {
      try {
        const snapshot = project.capture(program)
        if (snapshot) this.#write(path, key, snapshot, result)
      } catch {
        // The current check succeeded. Missing or read-only storage is fine.
      }
    }
    return { ...result, cache: "miss" }
  }

  #read(path: string, key: string, project: NpmProject): Success | undefined {
    try {
      if (!lstatSync(this.#root).isDirectory()) return
      const stat = lstatSync(path)
      if (!stat.isFile() || stat.size > maxBytes) return
      const { digest, snapshot, response } = JSON.parse(readFileSync(path, "utf8"))
      if (typeof response?.js !== "string" || checksum(key, snapshot, response) !== digest) return
      if (project.isCurrent(snapshot)) return response
    } catch {
      // Missing, damaged or obsolete entries are ordinary misses.
    }
    return undefined
  }

  #write(path: string, key: string, snapshot: unknown, response: Success): void {
    const data = JSON.stringify({ digest: checksum(key, snapshot, response), snapshot, response })
    if (Buffer.byteLength(data) > maxBytes) return
    mkdirSync(this.#root, { recursive: true, mode: 0o700 })
    if (!lstatSync(this.#root).isDirectory()) return
    // Concurrent builds must never see a partially written entry. A newer
    // result for a different input simply fails the next request's checksum.
    const temporary = path + "." + randomUUID()
    try {
      writeFileSync(temporary, data, { flag: "wx", mode: 0o600 })
      renameSync(temporary, path)
    } finally {
      rmSync(temporary, { force: true })
    }
  }
}
