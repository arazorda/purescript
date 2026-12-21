import { hash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads"
import ts from "typescript"

export interface ResolutionError {
  specifier: string
  message: string
}

interface VerifiedImport {
  specifier: string
  types: string
  url: string
  file: string
  root: string
}

export function realpath(file: string): string {
  try {
    return fs.realpathSync.native(file)
  } catch {
    return file
  }
}

// Keys identify the exact question TypeScript asked, including negative lookups.
const disk = {
  file: ts.sys.fileExists,
  directory: ts.sys.directoryExists,
  read: ts.sys.readFile,
  realpath,
  directories: (dir: string) => JSON.stringify(ts.sys.getDirectories(dir)),
}
type Probe = readonly [kind: keyof typeof disk, file: string, answer: string | boolean | null]

export interface ProjectSnapshot {
  root: string
  probes: Probe[]
  runtime: VerifiedImport[]
}

function fingerprint(value: string | boolean | null | undefined) {
  return typeof value === "string" ? hash("sha256", value) : value ?? null
}

// The script Node.js runs in a fresh worker thread to resolve specifiers.
const runtimeResolver = `
import { workerData } from "node:worker_threads"
const { port, signal, parent, specifiers } = workerData
port.postMessage(specifiers.map(specifier => {
  try { return { url: import.meta.resolve(specifier, parent) } }
  catch (error) { return { error: error.message } }
}))
Atomics.store(signal, 0, 1)
Atomics.notify(signal, 0)
`

// Preserve both forms of --conditions on the child thread.
const conditions = process.execArgv.filter((arg, i, argv) =>
  /^(--conditions|-C)=/.test(arg) || /^(--conditions|-C)$/.test(arg) || /^(--conditions|-C)$/.test(argv[i - 1] ?? ""))

type RuntimeResolution = { url: string } | { error: string }

// Resolve specifiers as an ES module at `parent` would, in a new thread so
// no manifest or real path is remembered from earlier calls.
function resolveAtRuntime(parent: string, specifiers: readonly string[]): RuntimeResolution[] {
  const { port1, port2 } = new MessageChannel()
  const signal = new Int32Array(new SharedArrayBuffer(4))
  const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(runtimeResolver)}`), {
    workerData: { port: port2, signal, parent, specifiers },
    transferList: [port2],
    // Keep the path before realpath so a cache hit can follow changed links.
    execArgv: [...conditions, "--experimental-import-meta-resolve", "--preserve-symlinks"],
    stdout: true,
    stderr: true,
  })
  try {
    if (Atomics.wait(signal, 0, 0, 60_000) === "timed-out") {
      throw new Error("Timed out resolving npm packages with Node.js")
    }
    return receiveMessageOnPort(port1)!.message as RuntimeResolution[]
  } finally {
    port1.close()
    void worker.terminate()
  }
}

function manifest(dir: string): { name?: string, version?: string, exports?: unknown } | undefined {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))
  } catch {
    return undefined
  }
}

// Compare physical directories. A separate @types package or another
// installation of the same version can still disagree with the runtime.
function packageRoot(file: string): string | undefined {
  const parts = file.split(path.sep)
  const last = parts.lastIndexOf("node_modules")
  if (last >= 0 && last + 1 < parts.length) {
    const end = last + (parts[last + 1]!.startsWith("@") ? 3 : 2)
    if (end < parts.length) return parts.slice(0, end).join(path.sep)
  }
  // A linked workspace may be outside node_modules.
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    if (typeof manifest(dir)?.name === "string") return dir
    if (path.dirname(dir) === dir) return undefined
  }
}

function describeRoot(dir: string) {
  const { name, version } = manifest(dir) ?? {}
  return `${name ?? "an unnamed package"}${version ? `@${version}` : ""} at ${dir}`
}

// Whether Node.js, resolving from `from`, loads JavaScript of the same
// physical package as the declarations TypeScript checked.
function verifyImport(specifier: string, typesFile: string | undefined, result: RuntimeResolution, from: string): VerifiedImport | ResolutionError {
  if (typesFile === undefined) {
    const reason = "error" in result ? `Node.js cannot resolve it from ${from}: ${result.error}`
      : "no installed declaration file identifies the runtime package"
    return { specifier, message: `Cannot import '${specifier}': ${reason}` }
  }
  const types = realpath(typesFile)
  const fail = (problem: string): ResolutionError => ({
    specifier,
    message: `Cannot import '${specifier}': TypeScript checks it against ${types}, but ${problem}`,
  })
  if ("error" in result) return fail(`Node.js cannot resolve it from ${from}: ${result.error}`)
  if (!result.url.startsWith("file:")) return fail(`Node.js loads ${result.url} instead`)
  const runtimeFile = fileURLToPath(result.url)
  const file = realpath(runtimeFile)
  if (!/\.[cm]?js$/.test(file)) return fail(`Node.js loads ${file}, which is not JavaScript`)
  if (!fs.statSync(runtimeFile, { throwIfNoEntry: false })?.isFile()) {
    return fail(`its JavaScript ${runtimeFile} is missing`)
  }
  const typesRoot = packageRoot(types)
  const runtimeRoot = packageRoot(file)
  if (!typesRoot || !runtimeRoot) return fail(`cannot identify both packages for ${runtimeFile} and ${types}`)
  if (typesRoot !== runtimeRoot) return fail(`Node.js loads ${describeRoot(runtimeRoot)} instead of ${describeRoot(typesRoot)} from ${from}`)
  return { specifier, types, url: result.url, file, root: runtimeRoot }
}

// For bare packages with an exports map, Node chooses the target solely
// from the manifest and conditions. Reuse its URL only if TS tracked that
// manifest and the same install is still nearest. Legacy main resolution
// can change when a file appears, so let Node repeat it.
function reusableExport({ specifier, url }: VerifiedImport, from: string, probes: Probe[]): boolean {
  if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(specifier)) return false
  const file = fileURLToPath(url)
  for (let dir = from; ; dir = path.dirname(dir)) {
    const pkg = path.join(dir, "node_modules", specifier)
    if (disk.directory(pkg)) {
      const json = path.join(pkg, "package.json")
      return file.startsWith(pkg + path.sep) && probes.some(([kind, name, value]) =>
        kind === "read" && name === json && value !== null) && manifest(pkg)?.exports != null
    }
    if (path.dirname(dir) === dir) return false
  }
}

const maxCharacters = 256 * 1024 * 1024

export class NpmProject {
  readonly #files = new Map<string, ts.SourceFile>()
  #characters = 0
  readonly #programs = new WeakMap<ts.Program, ProjectSnapshot & { imports: Map<string, string | undefined> }>()

  createProgram(file: string, source: ts.SourceFile, options: ts.CompilerOptions): ts.Program {
    const root = path.resolve(file)
    const directory = path.dirname(root)
    const canonical = ts.sys.useCaseSensitiveFileNames ? (s: string) => s : (s: string) => s.toLowerCase()
    const virtual = canonical(root)
    const parents = new Set<string>()
    for (let dir = directory; !parents.has(canonical(dir)); dir = path.dirname(dir)) parents.add(canonical(dir))

    const probes: Probe[] = []
    const imports = new Map<string, string | undefined>()
    // Memoize each disk lookup within this program. Keep answers until
    // capture so IDE requests and failed checks pay no hashing cost.
    function memo<T extends string | boolean | undefined>(kind: keyof typeof disk, read: (path: string) => T) {
      const seen = new Map<string, T>()
      return (name: string): T => {
        if (seen.has(name)) return seen.get(name)!
        const value = read(name)
        seen.set(name, value)
        probes.push([kind, name, value ?? null])
        return value
      }
    }
    const inputs = {
      file: memo("file", disk.file),
      directory: memo("directory", disk.directory),
      read: memo("read", disk.read),
      realpath: memo("realpath", disk.realpath),
      directories: memo("directories", disk.directories),
    }
    const moduleCache = ts.createModuleResolutionCache(directory, canonical, options)
    const settings = JSON.stringify(options)
    const host: ts.CompilerHost = {
      fileExists: name => canonical(name) === virtual || inputs.file(name),
      directoryExists: dir => parents.has(canonical(dir)) || inputs.directory(dir),
      readFile: name => canonical(name) === virtual ? source.text : inputs.read(name),
      realpath: name => canonical(name) === virtual ? name : inputs.realpath(name),
      getDirectories: dir => JSON.parse(inputs.directories(dir)),
      getSourceFile: (name, parse) => {
        if (canonical(name) === virtual) return source
        const text = inputs.read(name)
        if (text === undefined) return undefined
        const key = JSON.stringify([name, settings, parse])
        const cached = this.#files.get(key)
        const parsed = cached?.text === text ? cached : ts.createSourceFile(name, text, parse)
        // Reinsert at the end to keep recently used files across batches.
        if (cached) {
          this.#files.delete(key)
          this.#characters -= cached.text.length
        }
        if (text.length <= maxCharacters) {
          this.#files.set(key, parsed)
          this.#characters += text.length
          for (const [old, file] of this.#files) {
            if (this.#files.size <= 4096 && this.#characters <= maxCharacters) break
            this.#files.delete(old)
            this.#characters -= file.text.length
          }
        }
        return parsed
      },
      getDefaultLibFileName: ts.getDefaultLibFilePath,
      getDefaultLibLocation: () => path.dirname(ts.getDefaultLibFilePath(options)),
      writeFile: () => {},
      getCurrentDirectory: () => directory,
      getCanonicalFileName: canonical,
      useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
      getNewLine: () => "\n",
      resolveModuleNameLiterals: (literals, from, redirected, opts, containing) => literals.map(literal => {
        const mode = ts.getModeForUsageLocation(containing, literal, opts)
        const result = ts.resolveModuleName(literal.text, from, opts, host, moduleCache, redirected, mode)
        // Ambient declarations can satisfy TS without resolving a file.
        // Every import in the generated module still needs a runtime check.
        if (containing === source) imports.set(literal.text, result.resolvedModule?.resolvedFileName)
        return result
      }),
    }
    const program = ts.createProgram({ rootNames: [root], options, host })
    this.#programs.set(program, { root, probes, runtime: [], imports })
    return program
  }

  resolutionErrors(program: ts.Program, source: ts.SourceFile): ResolutionError[] {
    const { imports, runtime } = this.#programs.get(program)!
    if (!imports.size) return []
    const specifiers = [...imports.keys()]
    const results = resolveAtRuntime(pathToFileURL(source.fileName).href, specifiers)
    const errors: ResolutionError[] = []
    runtime.length = 0
    specifiers.forEach((specifier, i) => {
      const verified = verifyImport(specifier, imports.get(specifier), results[i]!, path.dirname(source.fileName))
      if ("message" in verified) errors.push(verified)
      else runtime.push(verified)
    })
    return errors
  }

  // Capture only after the entire batch passed, including runtime resolution.
  capture(program: ts.Program): ProjectSnapshot {
    const { root, probes, runtime } = this.#programs.get(program)!
    return { root, runtime, probes: probes.map(([kind, file, answer]) => [kind, file, fingerprint(answer)]) }
  }

  isCurrent({ root, probes, runtime }: ProjectSnapshot): boolean {
    if (!probes.every(([kind, name, answer]) => fingerprint(disk[kind](name)) === answer)) return false
    if (!runtime.length) return true
    const from = path.dirname(root)
    const results = runtime.every(entry => reusableExport(entry, from, probes))
      ? runtime : resolveAtRuntime(pathToFileURL(root).href, runtime.map(entry => entry.specifier))
    return runtime.every(({ specifier, types, file, root: pkg }, i) => {
      const verified = verifyImport(specifier, types, results[i]!, from)
      return !("message" in verified) && verified.types === types && verified.file === file && verified.root === pkg
    })
  }
}
