// A reusable TypeScript project for a long-running compiler worker.
//
// Each `createProgram` call is one batch: a virtual root module (generated
// imports) checked against the packages installed beside its output
// directory. Batches share parsed declaration files and module resolutions,
// so later batches only parse and resolve what changed:
//
// - All file system answers of a batch come from one snapshot, read at most
//   once per path, with the virtual root laid over it.
// - A parsed file is reused while its text is unchanged, compared by content
//   rather than timestamps, under a key of the TypeScript version, the
//   compiler options and the file's parse settings.
// - A module resolution records every file system answer it depended on
//   (existence, manifest contents, real paths) and is reused only while each
//   answer is unchanged in the new batch, so edited manifests, moved packages
//   and retargeted symlinks resolve again.
// - Both caches are bounded least-recently-used maps. Nothing is written to
//   disk and no process outlives a call.
//
// `resolutionErrors` compares TypeScript's resolution of each import with what
// Node.js loads at runtime from the output directory. Node.js caches package
// manifests and real paths for the life of a thread, so each comparison
// resolves in a fresh worker thread with import.meta.resolve, which resolves
// without executing package code.
//
// `capture` records what a checked program depended on as a serializable
// `ProjectSnapshot`: every file system answer of its batch, with file contents
// and directory listings as hashes, and the runtime file of each verified
// import. `isCurrent` replays those answers against the disk, under the same
// virtual root, and resolves the imports with Node.js again, without
// building a program.
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads"
import ts from "typescript"

export interface NpmProjectStats {
  /** Programs created. */
  programs: number
  /** Declaration and library files parsed, including reparses after changes. */
  sourceFilesParsed: number
  /** Parsed files reused from an earlier batch. */
  sourceFilesReused: number
  /** Cached files whose text changed, and were parsed again. */
  sourceFilesChanged: number
  /** Module resolutions computed, including recomputations after changes. */
  resolutionsComputed: number
  /** Module resolutions reused from an earlier batch. */
  resolutionsReused: number
  /** Cached resolutions whose file system inputs changed. */
  resolutionsChanged: number
  /** Cache entries dropped to stay within the limits. */
  evictions: number
  /** Parsed files currently cached. */
  cachedSourceFiles: number
  /** Total text length of the cached files. */
  cachedSourceText: number
  /** Module resolutions currently cached. */
  cachedResolutions: number
  /** Specifiers resolved with Node.js. */
  runtimeResolutions: number
}

export interface NpmProjectLimits {
  /** Most parsed files kept between batches. */
  sourceFiles?: number
  /** Most total text length of the parsed files kept between batches. */
  sourceText?: number
  /** Most module resolutions kept between batches. */
  resolutions?: number
}

export interface ResolutionError {
  specifier: string
  message: string
}

// One file system answer a resolution depended on.
type Probe =
  | { kind: "file" | "directory", path: string, value: boolean }
  | { kind: "read" | "realpath", path: string, value: string | undefined }
  | { kind: "directories", path: string, value: string }

interface CachedSourceFile {
  file: ts.SourceFile
  text: string
}

interface CachedResolution {
  result: ts.ResolvedModuleWithFailedLookupLocations
  probes: readonly Probe[]
}

// A bounded map that forgets the least recently used entries first.
class Lru<V> {
  readonly #entries = new Map<string, V>()
  readonly #limit: number
  readonly #weight: (value: V) => number
  readonly #maxWeight: number
  #total = 0
  evictions = 0

  constructor(limit: number, weight: (value: V) => number = () => 0, maxWeight = Infinity) {
    this.#limit = limit
    this.#weight = weight
    this.#maxWeight = maxWeight
  }

  get size(): number {
    return this.#entries.size
  }

  get weight(): number {
    return this.#total
  }

  get(key: string): V | undefined {
    const value = this.#entries.get(key)
    if (value !== undefined) {
      this.#entries.delete(key)
      this.#entries.set(key, value)
    }
    return value
  }

  set(key: string, value: V): void {
    this.delete(key)
    const weight = this.#weight(value)
    if (this.#limit <= 0 || weight > this.#maxWeight) return
    this.#entries.set(key, value)
    this.#total += weight
    for (const [oldest, old] of this.#entries) {
      if (this.#entries.size <= this.#limit && this.#total <= this.#maxWeight) break
      this.#entries.delete(oldest)
      this.#total -= this.#weight(old)
      this.evictions++
    }
  }

  delete(key: string): void {
    const value = this.#entries.get(key)
    if (value === undefined) return
    this.#entries.delete(key)
    this.#total -= this.#weight(value)
  }
}

// A JSON rendering with sorted keys, so equal options give equal keys.
function stableKey(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableKey).join(",")}]`
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort()
      .filter(key => typeof (value as Record<string, unknown>)[key] !== "function")
      .map(key => `${JSON.stringify(key)}:${stableKey((value as Record<string, unknown>)[key])}`).join(",")}}`
  }
  return value === undefined ? "null" : JSON.stringify(value)
}

const realpath = (file: string): string => {
  try {
    return fs.realpathSync.native(file)
  } catch {
    return file
  }
}

type ProbeKind = Probe["kind"]

interface Answer {
  kind: ProbeKind
  path: string
  value: boolean | string | undefined
}

// The file system as one batch sees it: each answer read once, with the
// virtual root file and its directories laid over the disk. Answers for the
// virtual root are never recorded, so a batch's answers are exactly what it
// read from the disk.
class Snapshot {
  readonly #answers = new Map<string, Answer>()
  readonly #canonical: (file: string) => string
  readonly #file: string
  readonly #text: string
  readonly #directories: ReadonlySet<string>

  constructor(file: string, text: string, canonical: (file: string) => string) {
    this.#canonical = canonical
    this.#file = canonical(file)
    this.#text = text
    const directories = new Set<string>()
    for (let dir = path.dirname(file); !directories.has(canonical(dir)); dir = path.dirname(dir)) {
      directories.add(canonical(dir))
    }
    this.#directories = directories
  }

  isVirtual(file: string): boolean {
    return this.#canonical(file) === this.#file
  }

  #answer<T extends boolean | string | undefined>(kind: ProbeKind, file: string, compute: () => T): T {
    const key = `${kind}\0${this.#canonical(file)}`
    const known = this.#answers.get(key)
    if (known) return known.value as T
    const value = compute()
    this.#answers.set(key, { kind, path: file, value })
    return value
  }

  /** Every answer read from the disk, in the order first asked. */
  answers(): IterableIterator<Answer> {
    return this.#answers.values()
  }

  fileExists(file: string): boolean {
    return this.isVirtual(file) || this.#answer("file", file, () => ts.sys.fileExists(file))
  }

  directoryExists(dir: string): boolean {
    return this.#directories.has(this.#canonical(dir)) || this.#answer("directory", dir, () => ts.sys.directoryExists(dir))
  }

  readFile(file: string): string | undefined {
    return this.isVirtual(file) ? this.#text : this.#answer("read", file, () => ts.sys.readFile(file))
  }

  realpath(file: string): string {
    return this.isVirtual(file) ? file : this.#answer("realpath", file, () => realpath(file))
  }

  getDirectories(dir: string): string[] {
    const listing = this.#answer("directories", dir, () => JSON.stringify(ts.sys.getDirectories(dir)))
    return JSON.parse(listing) as string[]
  }

  // Answer a recorded probe as this batch would.
  replay(probe: Pick<Probe, "kind" | "path">): boolean | string | undefined {
    switch (probe.kind) {
      case "file": return this.fileExists(probe.path)
      case "directory": return this.directoryExists(probe.path)
      case "read": return this.readFile(probe.path)
      case "realpath": return this.realpath(probe.path)
      case "directories": return JSON.stringify(this.getDirectories(probe.path))
    }
  }
}

// A module resolution host over a snapshot that records every answer.
function recordingHost(snapshot: Snapshot, probes: Probe[], currentDirectory: string): ts.ModuleResolutionHost {
  return {
    fileExists: file => {
      const value = snapshot.fileExists(file)
      probes.push({ kind: "file", path: file, value })
      return value
    },
    directoryExists: dir => {
      const value = snapshot.directoryExists(dir)
      probes.push({ kind: "directory", path: dir, value })
      return value
    },
    readFile: file => {
      const value = snapshot.readFile(file)
      probes.push({ kind: "read", path: file, value })
      return value
    },
    realpath: file => {
      const value = snapshot.realpath(file)
      probes.push({ kind: "realpath", path: file, value })
      return value
    },
    getDirectories: dir => {
      const value = snapshot.getDirectories(dir)
      probes.push({ kind: "directories", path: dir, value: JSON.stringify(value) })
      return value
    },
    getCurrentDirectory: () => currentDirectory,
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
  }
}

const parseKey = (settings: ts.ScriptTarget | ts.CreateSourceFileOptions): string =>
  typeof settings === "object"
    ? `${settings.languageVersion}\0${settings.impliedNodeFormat ?? ""}\0${settings.jsDocParsingMode ?? ""}`
    : `${settings}\0\0`

// The script Node.js runs in a fresh worker thread to resolve specifiers.
const runtimeResolver = `
import { workerData } from "node:worker_threads"
const { port, signal, parent, specifiers } = workerData
let reply
try {
  if (import.meta.resolve("./probe.js", "file:///npm-project/parent/x.js") !== "file:///npm-project/parent/probe.js") {
    throw new Error("import.meta.resolve ignores its parent: start Node.js with --experimental-import-meta-resolve")
  }
  reply = { results: specifiers.map(specifier => {
    try {
      return { url: import.meta.resolve(specifier, parent) }
    } catch (error) {
      return { error: String(error?.message ?? error) }
    }
  }) }
} catch (error) {
  reply = { failure: String(error?.message ?? error) }
}
port.postMessage(reply)
Atomics.store(signal, 0, 1)
Atomics.notify(signal, 0)
`

// Resolve conditions match the worker's own, e.g. --conditions=development.
function conditionFlags(argv: readonly string[]): string[] {
  const flags: string[] = []
  argv.forEach((arg, i) => {
    if (/^(--conditions|-C)=/.test(arg)) flags.push(arg)
    else if ((arg === "--conditions" || arg === "-C") && argv[i + 1] !== undefined) flags.push(arg, argv[i + 1]!)
  })
  return flags
}

type RuntimeResolution = { url: string } | { error: string }

// Resolve specifiers as an ES module at `parent` would, in a new thread so
// no manifest or real path is remembered from earlier calls.
function resolveAtRuntime(parent: string, specifiers: readonly string[]): RuntimeResolution[] {
  const { port1, port2 } = new MessageChannel()
  const signal = new Int32Array(new SharedArrayBuffer(4))
  const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(runtimeResolver)}`), {
    workerData: { port: port2, signal, parent, specifiers },
    transferList: [port2],
    execArgv: [...conditionFlags(process.execArgv), "--experimental-import-meta-resolve"],
    stdout: true,
    stderr: true,
  })
  try {
    if (Atomics.wait(signal, 0, 0, 60_000) === "timed-out") {
      throw new Error("Timed out resolving npm packages with Node.js")
    }
    const reply = receiveMessageOnPort(port1)?.message as { results: RuntimeResolution[] } | { failure: string } | undefined
    if (!reply) throw new Error("The Node.js resolver thread did not reply")
    if ("failure" in reply) throw new Error(reply.failure)
    return reply.results
  } finally {
    port1.close()
    void worker.terminate()
  }
}

interface PackageRoot {
  dir: string
  name?: string
  version?: string
}

function readManifest(dir: string): { name?: string, version?: string } | undefined {
  try {
    const manifest: unknown = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))
    if (manifest === null || typeof manifest !== "object") return {}
    const { name, version } = manifest as Record<string, unknown>
    return {
      ...(typeof name === "string" ? { name } : {}),
      ...(typeof version === "string" ? { version } : {}),
    }
  } catch {
    return undefined
  }
}

// The installed package a real file belongs to: the directory after the last
// node_modules, or else the nearest manifest with a name.
function packageRoot(file: string): PackageRoot | undefined {
  const parts = file.split(path.sep)
  const last = parts.lastIndexOf("node_modules")
  if (last >= 0 && last + 1 < parts.length - 1) {
    const length = parts[last + 1]!.startsWith("@") ? last + 3 : last + 2
    if (length < parts.length) {
      const dir = parts.slice(0, length).join(path.sep)
      return { dir, ...readManifest(dir) }
    }
  }
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const manifest = readManifest(dir)
    if (manifest?.name !== undefined) return { dir, ...manifest }
    if (path.dirname(dir) === dir) return undefined
  }
}

const describeRoot = (root: PackageRoot): string =>
  `${root.name ?? "an unnamed package"}${root.version ? `@${root.version}` : ""} at ${root.dir}`

function isSpecifier(node: ts.Statement): node is (ts.ImportDeclaration | ts.ExportDeclaration) & { moduleSpecifier: ts.StringLiteral } {
  if (ts.isImportDeclaration(node)) {
    return ts.isStringLiteral(node.moduleSpecifier) && !node.importClause?.isTypeOnly
  }
  return ts.isExportDeclaration(node) && !node.isTypeOnly
    && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)
}

const resolutionKey = (specifier: string, mode: ts.ResolutionMode): string => `${mode ?? ""}\0${specifier}`

/** An import Node.js resolved to the package TypeScript checked. */
interface VerifiedImport {
  specifier: string
  /** The real path of the declarations TypeScript checked. */
  types: string
  /** The real path of the JavaScript Node.js loads. */
  file: string
  /** The physical package root shared by declarations and JavaScript. */
  root: string
}

// What one program depended on, for resolutionErrors and capture.
interface ProgramState {
  root: string
  snapshot: Snapshot
  rootResolutions: ReadonlyMap<string, ts.ResolvedModuleFull | undefined>
  // Set by resolutionErrors: the imports it checked and those that passed.
  verification?: { checked: number, passed: VerifiedImport[] }
}

const snapshotFormat = "npm-project-snapshot/1"
const probeKinds: readonly ProbeKind[] = ["file", "directory", "read", "realpath", "directories"]

/**
 * What a checked program depended on, as plain JSON: every file system
 * answer of its batch, including transitive declarations, libraries,
 * manifests, missing files and directories, directory listings and real
 * paths, with contents and listings as hashes, and each import Node.js
 * verified. Treat it as opaque, apart from storing it as JSON.
 */
export interface ProjectSnapshot {
  readonly format: typeof snapshotFormat
  /** The virtual root file the program was created for. */
  readonly root: string
  readonly caseSensitive: boolean
  /** [kind, path, answer]: a boolean, a real path, or a hash (null when unreadable). */
  readonly probes: readonly (readonly [ProbeKind, string, boolean | string | null])[]
  readonly runtime: readonly VerifiedImport[]
}

const hash = (text: string): string => createHash("sha256").update(text).digest("base64url").slice(0, 22)

// The recorded form of an answer: contents and listings as hashes.
function recordedAnswer(kind: ProbeKind, value: boolean | string | undefined): boolean | string | null {
  if (value === undefined) return null
  if (typeof value === "string" && kind !== "realpath") return hash(value)
  return value
}

const isString = (value: unknown): value is string => typeof value === "string"
const isPath = (value: unknown): value is string => isString(value) && path.isAbsolute(value)

// The snapshot in `value`, if it has the expected shape.
function parseSnapshot(value: unknown): ProjectSnapshot | undefined {
  if (value === null || typeof value !== "object") return undefined
  const { format, root, caseSensitive, probes, runtime } = value as Record<string, unknown>
  if (format !== snapshotFormat || !isPath(root) || typeof caseSensitive !== "boolean") return undefined
  if (!Array.isArray(probes) || !probes.every(probe =>
    Array.isArray(probe) && probe.length === 3 && probeKinds.includes(probe[0]) && isPath(probe[1])
    && (probe[0] === "file" || probe[0] === "directory" ? typeof probe[2] === "boolean"
      : probe[0] === "realpath" ? isString(probe[2])
      : isString(probe[2]) || probe[2] === null))) return undefined
  if (!Array.isArray(runtime) || !runtime.every(entry =>
    entry !== null && typeof entry === "object" && isString(entry.specifier)
    && isPath(entry.types) && isPath(entry.file) && isPath(entry.root))) return undefined
  return value as ProjectSnapshot
}

// Whether Node.js, resolving from `from`, loads JavaScript of the same
// physical package as the declarations TypeScript checked.
function verifyImport(specifier: string, typesFile: string, result: RuntimeResolution, from: string): VerifiedImport | ResolutionError {
  const types = realpath(typesFile)
  const fail = (problem: string): ResolutionError => ({
    specifier,
    message: `Cannot import '${specifier}': TypeScript checks it against ${types}, but ${problem}`,
  })
  if ("error" in result) return fail(`Node.js cannot resolve it from ${from}: ${result.error}`)
  if (!result.url.startsWith("file:")) return fail(`Node.js loads ${result.url} instead`)
  const runtimeFile = fileURLToPath(result.url)
  if (!/\.[cm]?js$/.test(runtimeFile)) return fail(`Node.js loads ${runtimeFile}, which is not JavaScript`)
  if (!fs.statSync(runtimeFile, { throwIfNoEntry: false })?.isFile()) {
    return fail(`its JavaScript ${runtimeFile} is missing`)
  }
  const file = realpath(runtimeFile)
  const typesRoot = packageRoot(types)
  const runtimeRoot = packageRoot(file)
  if (!typesRoot && !runtimeRoot) return fail("the runtime and declaration package roots are unknown")
  // Only the same physical package is verified: another copy, even of the
  // same name and version, or a separate @types package may differ.
  if (typesRoot && runtimeRoot) {
    if (typesRoot.dir === runtimeRoot.dir) return { specifier, types, file, root: runtimeRoot.dir }
    return fail(`Node.js loads ${describeRoot(runtimeRoot)} instead of ${describeRoot(typesRoot)} from ${from}`)
  }
  return fail(`Node.js loads ${runtimeFile} from ${from}, outside that package`)
}

export class NpmProject {
  readonly #sourceFiles: Lru<CachedSourceFile>
  readonly #resolutions: Lru<CachedResolution>
  // The batch of each program created here.
  readonly #programs = new WeakMap<ts.Program, ProgramState>()
  readonly #canonical = ts.sys.useCaseSensitiveFileNames
    ? (file: string) => file
    : (file: string) => file.toLowerCase()
  readonly #counters = {
    programs: 0,
    sourceFilesParsed: 0,
    sourceFilesReused: 0,
    sourceFilesChanged: 0,
    resolutionsComputed: 0,
    resolutionsReused: 0,
    resolutionsChanged: 0,
    runtimeResolutions: 0,
  }

  constructor(limits: NpmProjectLimits = {}) {
    this.#sourceFiles = new Lru<CachedSourceFile>(
      limits.sourceFiles ?? 4096, entry => entry.text.length, limits.sourceText ?? 256 * 1024 * 1024)
    this.#resolutions = new Lru<CachedResolution>(limits.resolutions ?? 32768)
  }

  get stats(): NpmProjectStats {
    return {
      ...this.#counters,
      evictions: this.#sourceFiles.evictions + this.#resolutions.evictions,
      cachedSourceFiles: this.#sourceFiles.size,
      cachedSourceText: this.#sourceFiles.weight,
      cachedResolutions: this.#resolutions.size,
    }
  }

  /**
   * Create a program rooted at the virtual module `file`, an absolute path
   * whose directory need not exist, with `source` as its contents. Packages
   * resolve from the directory of `file`.
   */
  createProgram(file: string, source: ts.SourceFile, options: ts.CompilerOptions): ts.Program {
    this.#counters.programs++
    const root = path.resolve(file)
    const currentDirectory = path.dirname(root)
    const snapshot = new Snapshot(root, source.text, this.#canonical)
    const settingsKey = `${ts.version}\0${stableKey(options)}`
    const rootResolutions = new Map<string, ts.ResolvedModuleFull | undefined>()

    const resolve = (literal: ts.StringLiteralLike, containingFile: string, containingSourceFile: ts.SourceFile,
      redirected: ts.ResolvedProjectReference | undefined, resolutionOptions: ts.CompilerOptions) => {
      const mode = ts.getModeForUsageLocation(containingSourceFile, literal, resolutionOptions)
      const compute = () => {
        const probes: Probe[] = []
        const host = recordingHost(snapshot, probes, currentDirectory)
        const result = ts.resolveModuleName(literal.text, containingFile, resolutionOptions, host, undefined, redirected, mode)
        this.#counters.resolutionsComputed++
        return { result, probes }
      }
      let resolution: CachedResolution
      if (redirected) {
        resolution = compute()
      } else {
        // A resolution depends on the containing directory, not the file.
        const optionsKey = resolutionOptions === options ? settingsKey : `${ts.version}\0${stableKey(resolutionOptions)}`
        const key = `${optionsKey}\0${this.#canonical(path.dirname(containingFile))}\0${resolutionKey(literal.text, mode)}`
        const cached = this.#resolutions.get(key)
        if (cached && cached.probes.every(probe => snapshot.replay(probe) === probe.value)) {
          this.#counters.resolutionsReused++
          resolution = cached
        } else {
          if (cached) this.#counters.resolutionsChanged++
          resolution = compute()
          this.#resolutions.set(key, resolution)
        }
      }
      if (snapshot.isVirtual(containingFile)) {
        rootResolutions.set(resolutionKey(literal.text, mode), resolution.result.resolvedModule)
      }
      return resolution.result
    }

    const host: ts.CompilerHost = {
      getSourceFile: (fileName, settings) => {
        if (snapshot.isVirtual(fileName)) return source
        const text = snapshot.readFile(fileName)
        const key = `${settingsKey}\0${parseKey(settings)}\0${fileName}`
        if (text === undefined) {
          this.#sourceFiles.delete(key)
          return undefined
        }
        const cached = this.#sourceFiles.get(key)
        if (cached?.text === text) {
          this.#counters.sourceFilesReused++
          return cached.file
        }
        if (cached) this.#counters.sourceFilesChanged++
        this.#counters.sourceFilesParsed++
        const parsed = ts.createSourceFile(fileName, text, settings)
        this.#sourceFiles.set(key, { file: parsed, text })
        return parsed
      },
      getDefaultLibFileName: compilerOptions => ts.getDefaultLibFilePath(compilerOptions),
      getDefaultLibLocation: () => path.dirname(ts.getDefaultLibFilePath(options)),
      writeFile: () => {},
      getCurrentDirectory: () => currentDirectory,
      getCanonicalFileName: this.#canonical,
      useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
      getNewLine: () => "\n",
      fileExists: fileName => snapshot.fileExists(fileName),
      readFile: fileName => snapshot.readFile(fileName),
      directoryExists: dir => snapshot.directoryExists(dir),
      realpath: fileName => snapshot.realpath(fileName),
      getDirectories: dir => snapshot.getDirectories(dir),
      resolveModuleNameLiterals: (literals, containingFile, redirected, resolutionOptions, containingSourceFile) =>
        literals.map(literal => resolve(literal, containingFile, containingSourceFile, redirected, resolutionOptions)),
    }

    const program = ts.createProgram({ rootNames: [root], options, host })
    this.#programs.set(program, { root, snapshot, rootResolutions })
    return program
  }

  /**
   * Compare TypeScript's resolution of each runtime import of `source` with
   * Node.js resolution from the same file, so the checked declarations belong
   * to the package that runs. Imports TypeScript cannot resolve are left to
   * its own diagnostics.
   */
  resolutionErrors(program: ts.Program, source: ts.SourceFile): ResolutionError[] {
    const state = this.#programs.get(program)
    if (state) delete state.verification
    const resolutions = state?.rootResolutions
    const checked = new Map<string, ts.ResolvedModuleFull>()
    for (const statement of source.statements) {
      if (!isSpecifier(statement)) continue
      const specifier = statement.moduleSpecifier.text
      if (checked.has(specifier)) continue
      const mode = ts.getModeForUsageLocation(source, statement.moduleSpecifier, program.getCompilerOptions())
      const resolved = resolutions
        ? resolutions.get(resolutionKey(specifier, mode))
        // A program from elsewhere: resolve as TypeScript would, from disk.
        : ts.resolveModuleName(specifier, source.fileName, program.getCompilerOptions(), ts.sys, undefined, undefined, mode).resolvedModule
      if (resolved) checked.set(specifier, resolved)
    }
    const passed: VerifiedImport[] = []
    if (state && this.#canonical(path.resolve(source.fileName)) === this.#canonical(state.root)) {
      state.verification = { checked: checked.size, passed }
    }
    if (!checked.size) return []
    const specifiers = [...checked.keys()]
    const from = path.dirname(source.fileName)
    this.#counters.runtimeResolutions += specifiers.length
    const runtime = resolveAtRuntime(pathToFileURL(source.fileName).href, specifiers)
    const errors: ResolutionError[] = []
    specifiers.forEach((specifier, i) => {
      const verified = verifyImport(specifier, checked.get(specifier)!.resolvedFileName, runtime[i]!, from)
      if ("message" in verified) errors.push(verified)
      else passed.push(verified)
    })
    return errors
  }

  /**
   * What `program` depended on, once `resolutionErrors` found no errors for
   * its root module. Undefined for a program created elsewhere or whose
   * imports Node.js did not all verify.
   */
  capture(program: ts.Program): ProjectSnapshot | undefined {
    const state = this.#programs.get(program)
    const verification = state?.verification
    if (!state || !verification || verification.passed.length !== verification.checked) return undefined
    const probes = [...state.snapshot.answers()].map(({ kind, path: file, value }) =>
      [kind, file, recordedAnswer(kind, value)] as const)
    return {
      format: snapshotFormat,
      root: state.root,
      caseSensitive: ts.sys.useCaseSensitiveFileNames,
      probes,
      runtime: verification.passed.map(entry => ({ ...entry })),
    }
  }

  /**
   * Whether a captured snapshot still describes the disk: every recorded
   * answer is unchanged and Node.js, in a fresh thread, still loads the same
   * runtime file of the same package for every import. Anything malformed or
   * failing is not current.
   */
  isCurrent(snapshot: unknown): boolean {
    try {
      const parsed = parseSnapshot(snapshot)
      if (!parsed || parsed.caseSensitive !== ts.sys.useCaseSensitiveFileNames) return false
      // The same virtual root, so its directories exist as they did.
      const disk = new Snapshot(parsed.root, "", this.#canonical)
      for (const [kind, file, recorded] of parsed.probes) {
        if (disk.isVirtual(file)) return false
        if (recordedAnswer(kind, disk.replay({ kind, path: file })) !== recorded) return false
      }
      if (!parsed.runtime.length) return true
      this.#counters.runtimeResolutions += parsed.runtime.length
      const from = path.dirname(parsed.root)
      const results = resolveAtRuntime(pathToFileURL(parsed.root).href, parsed.runtime.map(entry => entry.specifier))
      return parsed.runtime.every((entry, i) => {
        const verified = verifyImport(entry.specifier, entry.types, results[i]!, from)
        return !("message" in verified)
          && verified.types === entry.types && verified.file === entry.file && verified.root === entry.root
      })
    } catch {
      return false
    }
  }
}
