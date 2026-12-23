import { once } from "node:events"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Worker } from "node:worker_threads"
import ts from "typescript"
import { disk, type Inputs, type Read } from "./cache.ts"

const options: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  strict: true,
  types: [],
}

export type Resolution = { specifier: string } & ({ tag: "resolved", url: string } | { tag: "missing", reason: string })

export async function resolveAtRuntime(directory: string, specifiers: string[]): Promise<Resolution[]> {
  const parent = pathToFileURL(join(directory, "foreign.js")).href
  const worker = new Worker(new URL("./resolver.mjs", import.meta.url), { workerData: { parent, specifiers } })
  const [resolutions] = await once(worker, "message") as [Resolution[]]
  return resolutions
}

// Undefined for a workspace package linked from outside node_modules.
const packageRoot = (url: string) => /^.*\/node_modules\/(?:@[^/]+\/)?[^/]+/.exec(url)?.[0]

// Node.js must load JavaScript of the installation TypeScript checked. A
// separate @types package or another copy can disagree with it, except for
// Node.js built-in modules whose declarations live in @types/node.
export function packageProblem(resolution: Resolution, types: string): string | undefined {
  if (resolution.tag === "missing") return `Node.js cannot resolve it: ${resolution.reason}`
  const { url } = resolution
  const typesRoot = packageRoot(pathToFileURL(types).href)
  if (url.startsWith("node:")) {
    return typesRoot?.endsWith("/node_modules/@types/node") ? undefined : `TypeScript checks ${types}, not @types/node`
  }
  if (packageRoot(url) !== typesRoot) return `TypeScript checks ${types}, but Node.js loads ${url}`
  return url.startsWith("file:") && disk.fileExists(fileURLToPath(url)) ? undefined : `its JavaScript ${url} is missing`
}

function ancestors(start: string): string[] {
  const dirs: string[] = []
  let dir = start
  while (true) {
    dirs.push(dir)
    const parent = dirname(dir)
    if (parent === dir) return dirs
    dir = parent
  }
}

export class NpmProject {
  readonly #parsed = new Map<string, ts.SourceFile>()

  // A program for one generated module beside the emitted JavaScript.
  // Declarations keep their parse while their text is unchanged.
  open(directory: string, text: string, builtins = false, sourceDirectory?: string): { program: ts.Program, source: ts.SourceFile, reads: Inputs["reads"] } {
    const file = join(directory, "__purs_npm.mts")
    // Mark the virtual module as ESM so NodeNext picks "import" exports (.d.mts)
    // to match Node.js at runtime rather than falling back to "require" (.d.cts).
    const source = ts.createSourceFile(file, text, { languageVersion: ts.ScriptTarget.ES2022, impliedNodeFormat: ts.ModuleKind.ESNext }, true)
    const reads: Read[] = []
    const record = <T extends Read[2]>(kind: Read[0], read: (path: string) => T) => {
      const answers = new Map<string, T>()
      return (path: string): T => {
        const known = answers.get(path)
        if (known !== undefined) return known
        const answer = read(path)
        answers.set(path, answer)
        reads.push([kind, path, answer])
        return answer
      }
    }
    const fileExists = record("fileExists", disk.fileExists)
    const readFile = record("readFile", disk.readFile)
    const directoryExists = record("directoryExists", disk.directoryExists)
    // In monorepos where output/ lives at the workspace root, look for
    // package-local node_modules/@types walking up from the .purs source
    // before falling back to the output directory's ancestors.
    let typeRoots: string[] | undefined
    if (sourceDirectory) {
      const outputAncestors = ancestors(directory)
      const outputSet = new Set(outputAncestors)
      const searchDirs = [...ancestors(sourceDirectory).filter(d => !outputSet.has(d)), ...outputAncestors]
      const found = searchDirs.map(d => join(d, "node_modules", "@types")).filter(directoryExists)
      if (found.length) typeRoots = found
    }
    const compilerOptions: ts.CompilerOptions = {
      ...options,
      ...(builtins ? { types: ["node"] } : {}),
      ...(typeRoots ? { typeRoots } : {}),
    }
    const host: ts.CompilerHost = {
      ...ts.createCompilerHost(compilerOptions),
      getCurrentDirectory: () => directory,
      fileExists: path => path === source.fileName || fileExists(path),
      readFile,
      directoryExists,
      realpath: record("realpath", disk.realpath),
      getSourceFile: (path, parse) => {
        if (path === source.fileName) return source
        const text = readFile(path)
        if (text === undefined) return undefined
        const key = JSON.stringify([path, parse])
        const known = this.#parsed.get(key)
        if (known?.text === text) return known
        const parsed = ts.createSourceFile(path, text, parse)
        this.#parsed.set(key, parsed)
        return parsed
      },
    }
    return { program: ts.createProgram([source.fileName], compilerOptions, host), source, reads }
  }
}

export const messageOf = (diagnostic: ts.Diagnostic) =>
  `TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`
