// Trusted build output. The digest detects stale inputs and accidental damage
// before we interpret a snapshot or reuse generated JavaScript.
import { createHash, hash, randomUUID } from "node:crypto"
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import ts from "typescript"
import { checkBatch, options, type BatchRequest, type CallBatchResult } from "./checker.ts"
import type { NpmProject, ProjectSnapshot } from "./project.ts"

type Success = Extract<CallBatchResult, { js: string }>
type Entry = { digest: string, snapshot: ProjectSnapshot, response: Success }
const maxBytes = 8 * 1024 * 1024

export class BatchCache {
  readonly #root: string
  readonly #toolchain?: string

  constructor(root: string) {
    this.#root = root
    try {
      const compiler = import.meta.resolve("typescript")
      const id = createHash("sha256").update(JSON.stringify([process.version, process.platform, process.arch,
        process.execArgv, process.env.NODE_OPTIONS, ts.version, ts.sys.useCaseSensitiveFileNames,
        compiler, options, import.meta.url, process.argv[1]]))
      for (const file of ["checker.ts", "worker.ts", "project.ts", "cache.ts", compiler]) {
        id.update(readFileSync(new URL(file, import.meta.url)))
      }
      if (process.argv[1]) id.update(readFileSync(process.argv[1]))
      this.#toolchain = id.digest("hex")
    } catch {
      // No reuse when we can't identify the checker.
    }
  }

  check(directory: string, request: BatchRequest, project: NpmProject) {
    const root = this.#root
    const path = join(root, basename(directory) + ".json")
    const enabled = this.#toolchain && dirname(directory) === dirname(root)
    const checksum = (snapshot: ProjectSnapshot, response: Success) =>
      hash("sha256", JSON.stringify([this.#toolchain, directory, request, snapshot, response]))

    if (enabled) {
      try {
        const stat = lstatSync(path)
        if (stat.isFile() && stat.size <= maxBytes && lstatSync(root).isDirectory()) {
          const { digest, snapshot, response } = JSON.parse(readFileSync(path, "utf8")) as Entry
          if (digest === checksum(snapshot, response) && project.isCurrent(snapshot)) {
            return { ...response, cache: "hit" as const }
          }
        }
      } catch {
        // Missing or damaged entries get checked again.
      }
    }

    let snapshot: ProjectSnapshot | undefined
    const response = checkBatch(directory, request, project, program => { snapshot = project.capture(program) })
    if (enabled && snapshot && "js" in response) {
      const temporary = path + "." + randomUUID()
      try {
        const data = JSON.stringify({ digest: checksum(snapshot, response), snapshot, response })
        mkdirSync(root, { recursive: true, mode: 0o700 })
        if (Buffer.byteLength(data) <= maxBytes && lstatSync(root).isDirectory()) {
          writeFileSync(temporary, data, { flag: "wx", mode: 0o600 })
          renameSync(temporary, path)
        }
      } catch {
        // Cache storage is optional, including cleanup on read-only volumes.
        try { rmSync(temporary, { force: true }) } catch {}
      }
    }
    return { ...response, cache: "miss" as const }
  }
}
