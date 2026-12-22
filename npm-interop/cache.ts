// Reuse a successful check while everything it read is unchanged. This file
// runs on every build, so it must not load TypeScript.
import { hash } from "node:crypto"
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { Checked, Request } from "./protocol.ts"

const attempt = <T, F>(read: () => T, missing: F): T | F => {
  try { return read() } catch { return missing }
}

export const disk = {
  fileExists: (path: string) => attempt(() => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false, false),
  directoryExists: (path: string) => attempt(() => statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false, false),
  readFile: (path: string) => attempt(() => readFileSync(path, "utf8"), undefined),
  realpath: (path: string) => attempt(() => realpathSync.native(path), path),
}

// Everything TypeScript asked, including for files that do not exist.
export type Read = [kind: keyof typeof disk, path: string, answer: string | boolean | undefined]
export interface Inputs { reads: Read[], packages: { specifier: string, url: string }[] }
interface Entry extends Inputs { key: string, response: Checked }

const digest = (answer: Read[2]) => typeof answer === "string" ? hash("sha256", answer) : answer ?? null

const toolchain = JSON.stringify([process.version, process.execArgv, process.env.NODE_OPTIONS,
  ...["cache.ts", "checker.ts", "project.ts", "node_modules/typescript/package.json"]
    .map(file => readFileSync(join(import.meta.dirname, file), "utf8"))])
const keyOf = (request: Request) => hash("sha256", toolchain + JSON.stringify(request))
const fileOf = (request: Request) => join(request.directory, "npm.json")

export function load(request: Request): Checked | undefined {
  // The check looks for packages here, so creating it later would be a change.
  mkdirSync(request.directory, { recursive: true })
  const entry = attempt(() => JSON.parse(readFileSync(fileOf(request), "utf8")) as Entry, undefined)
  if (entry?.key !== keyOf(request)) return undefined
  const parent = pathToFileURL(fileOf(request)).href
  const fresh = entry.reads.every(([kind, path, answer]) => digest(disk[kind](path)) === answer) &&
    entry.packages.every(({ specifier, url }) =>
      attempt(() => import.meta.resolve(specifier, parent), undefined) === url &&
      (!url.startsWith("file:") || disk.fileExists(fileURLToPath(url))))
  return fresh ? entry.response : undefined
}

export function save(request: Request, response: Checked, { reads, packages }: Inputs): void {
  const entry = { key: keyOf(request), reads: reads.map(([kind, path, answer]) => [kind, path, digest(answer)]), packages, response }
  writeFileSync(fileOf(request), JSON.stringify(entry))
}
