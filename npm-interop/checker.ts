import { resolve } from "node:path"
import ts from "typescript"

const types = { Int: "number", Number: "number", Boolean: "boolean", String: "string" }
type Primitive = keyof typeof types

// The compiler will supply this after resolving the PureScript signature.
// All imports in this prototype return an Effect.
export interface NpmImport {
  specifier: string
  name: string
  args: readonly Primitive[]
  result: Exclude<Primitive, "Int">
}

// The same shape before its type names are known to be supported, as the
// compiler sends it to the worker.
export interface ImportRequest {
  specifier: string
  name: string
  args: readonly string[]
  result: string
}

export interface ImportError {
  index: number
  message: string
}

export type BatchResult = { js: string } | { errors: ImportError[] }

// A call whose argument types come from the PureScript expression. A
// primitive name is a runtime value, a literal is checked as its literal type
// and a record is a fresh inline object, so excess fields are reported.
export type Arg =
  | string
  | { literal: boolean | string | number }
  | { record: { readonly [key: string]: Arg } }

export interface CallRequest {
  specifier: string
  name: string
  args: readonly Arg[]
}

// What a call returns once its effect runs. Unions have exactly two members,
// with plain values before promises.
export type Result = "String" | "Number" | "Boolean" | { promise: Result } | { union: [Result, Result] }

export interface BatchRequest {
  imports?: readonly ImportRequest[]
  calls?: readonly CallRequest[]
}

// 'kind' is only set when a request has both imports and calls, so a request
// of one kind keeps the milestone 1 error shape.
export interface BatchError extends ImportError {
  kind?: "import" | "call"
}

export type CallBatchResult =
  | { js: string, results?: Result[] }
  | { errors: BatchError[] }

// Words that cannot name a module-level binding in strict ES module code.
const reserved = new Set(`
  await break case catch class const continue debugger default delete do else
  enum export extends false finally for function if import in instanceof new
  null return super switch this throw true try typeof var void while with yield
  implements interface let package private protected public static
  arguments eval
`.trim().split(/\s+/))

function isPrimitive(type: string): type is Primitive {
  return Object.hasOwn(types, type)
}

function unsupported(type: string, position: string): string {
  return `Unsupported ${position} type '${type}': expected Int, Number, String or Boolean`
}

function validateSpecifier(specifier: string): string[] {
  if (specifier === "" || specifier.trim() !== specifier || /[\u0000-\u001f\u007f\\]/.test(specifier)) {
    return [`Invalid package specifier ${JSON.stringify(specifier)}`]
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(specifier) || specifier.startsWith("/")) {
    // URLs (data:, file:, node:, http:) and absolute paths would bypass the
    // consumer's package resolution, and data: would inline arbitrary code.
    return [`Unsupported specifier '${specifier}': expected an npm package or a relative path`]
  }
  return []
}

// Explain every reason an import cannot be checked before asking TypeScript.
function validate(entry: ImportRequest, seen: ReadonlySet<string>): string[] {
  const problems: string[] = []
  const { specifier, name, args, result } = entry
  if (name.includes("'")) {
    problems.push(`Cannot import '${name}': primes are not valid in JavaScript export names`)
  } else if (!/^[a-z_][A-Za-z0-9_]*$/.test(name)) {
    problems.push(`Cannot import '${name}': expected a simple named export starting with a lowercase letter or '_'`)
  } else if (reserved.has(name)) {
    problems.push(`Cannot import '${name}': it is reserved in JavaScript modules`)
  } else if (seen.has(name)) {
    problems.push(`Cannot import '${name}' twice in the same module`)
  }
  problems.push(...validateSpecifier(specifier))
  args.forEach((arg, i) => {
    if (!isPrimitive(arg)) problems.push(unsupported(arg, `argument ${i + 1}`))
  })
  if (result === "Int") {
    problems.push("Unsupported result type 'Int': a JavaScript number does not guarantee an integer; use Number")
  } else if (!isPrimitive(result)) {
    problems.push(unsupported(result, "result"))
  }
  return problems
}

// One adapter per import. Generated module-level names start with '$', which
// a validated export name never contains, so imports cannot collide with
// adapters or with each other.
function adapter({ specifier, name, args, result }: NpmImport, index: number): string {
  const target = `$npm${index}`
  const params = args.map((_, i) => `arg${i}`)
  const curried = args.map((arg, i) => `(${params[i]}: ${types[arg]}) => `).join("")
  // Keep the call out of return position so a desired type cannot influence
  // generic inference. Only the final thunk may invoke the library.
  return `import { ${name} as ${target} } from ${JSON.stringify(specifier)}
export const ${name} = ${curried}(): ${types[result]} => {
  const value = ${target}(${params.join(", ")})
  return value
}
`
}

function isLiteral(arg: Arg): arg is { literal: boolean | string | number } {
  return typeof arg === "object" && arg !== null && "literal" in arg
}

function isRecord(arg: Arg): arg is { record: { readonly [key: string]: Arg } } {
  return typeof arg === "object" && arg !== null && "record" in arg
}

function validateArg(arg: Arg, position: string): string[] {
  if (typeof arg === "string") return isPrimitive(arg) ? [] : [unsupported(arg, position)]
  if (isLiteral(arg)) {
    const { literal } = arg
    return typeof literal === "boolean" || typeof literal === "string" ||
      (typeof literal === "number" && Number.isFinite(literal))
      ? []
      : [`Unsupported ${position} literal ${String(literal)}: expected a Boolean, String or finite Number`]
  }
  if (isRecord(arg) && typeof arg.record === "object" && arg.record !== null) {
    return Object.entries(arg.record).flatMap(([key, field]) =>
      validateArg(field, `field ${JSON.stringify(key)} of ${position}`))
  }
  return [`Unsupported ${position}: expected a primitive type, a literal or a record`]
}

function validateCall({ specifier, name, args }: CallRequest): string[] {
  const problems: string[] = []
  // The export name only appears as the imported name of an aliased import, so
  // JavaScript keywords are fine; 'default' is not a named export.
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) || name === "default") {
    problems.push(`Cannot call '${name}': expected a simple named export`)
  }
  problems.push(...validateSpecifier(specifier))
  args.forEach((arg, i) => problems.push(...validateArg(arg, `argument ${i + 1}`)))
  return problems
}

// Field names are written bare when they can be, which keeps TypeScript's
// messages readable, and quoted otherwise. A '__proto__' key in an object
// literal would set the prototype instead of a field, so that key alone is
// written as a computed property.
const property = (name: string) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name)
const key = (name: string) => name === "__proto__" ? `["__proto__"]` : property(name)

// The static type of a curried parameter as PureScript passes it.
function argType(arg: Arg): string {
  if (typeof arg === "string") return types[arg as Primitive]
  if (isLiteral(arg)) return JSON.stringify(arg.literal)
  const fields = Object.entries(arg.record).map(([name, field]) => `${property(name)}: ${argType(field)}`)
  return `{ ${fields.join("; ")} }`
}

// The argument expression. Literals are the checked constants rather than the
// passed value, and a record is rebuilt with exactly its checked fields, so
// TypeScript sees a fresh literal and the library never receives a shared
// PureScript value it could mutate.
function argValue(arg: Arg, path: string): string {
  if (typeof arg === "string") return path
  if (isLiteral(arg)) return JSON.stringify(arg.literal)
  const fields = Object.entries(arg.record).map(([name, field]) =>
    `${key(name)}: ${argValue(field, `${path}[${JSON.stringify(name)}]`)}`)
  return `{ ${fields.join(", ")} }`
}

// The probe and the runtime adapter are the same code: the inferred type of
// the delayed call is the result. Nothing runs during inference.
function callAdapter({ specifier, name, args }: CallRequest, index: number): string {
  const target = `$npmCallTarget${index}`
  const params = args.map((arg, i) => `(a${i}: ${argType(arg)}) => `).join("")
  const values = args.map((arg, i) => argValue(arg, `a${i}`)).join(", ")
  return `import { ${name} as ${target} } from ${JSON.stringify(specifier)}
export const $npmCall${index} = ${params}() => ${target}(${values})
`
}

type Entry =
  | { kind: "import", index: number, request: NpmImport }
  | { kind: "call", index: number, request: CallRequest }

const targetName = (entry: Entry) => entry.kind === "import" ? `$npm${entry.index}` : `$npmCallTarget${entry.index}`

// Strict TS still accepts an explicit 'any' on either side of the call.
function importProblems(call: ts.CallExpression, checker: ts.TypeChecker): string[] {
  const problems: string[] = []
  const signature = checker.getResolvedSignature(call)
  if (!signature || checker.getTypeAtLocation(call).flags & ts.TypeFlags.Any) {
    problems.push("Cannot verify an untyped result (any)")
  }
  for (const param of signature?.parameters ?? []) {
    if (checker.getTypeOfSymbolAtLocation(param, call).flags & ts.TypeFlags.Any) {
      problems.push(`Cannot verify parameter '${param.name}' (any)`)
    }
  }
  return problems
}

// Every argument and record field must meet a declared type other than any,
// in the overload TypeScript selected.
function argumentProblems(call: ts.CallExpression, checker: ts.TypeChecker): string[] {
  const problems: string[] = []
  function visit(expression: ts.Expression, position: string): void {
    const expected = checker.getContextualType(expression)
    if (!expected || expected.flags & ts.TypeFlags.Any) {
      problems.push(`Cannot verify ${position}: the declaration accepts any`)
      return
    }
    if (ts.isObjectLiteralExpression(expression)) {
      for (const property of expression.properties) {
        if (!ts.isPropertyAssignment(property)) continue
        const name = ts.isComputedPropertyName(property.name)
          ? (property.name.expression as ts.StringLiteral).text
          : (property.name as ts.StringLiteral | ts.Identifier).text
        visit(property.initializer, `field ${JSON.stringify(name)} of ${position}`)
      }
    }
  }
  call.arguments.forEach((argument, i) => visit(argument, `argument ${i + 1}`))
  return problems
}

const order = (result: Result) =>
  typeof result === "string" ? ["String", "Number", "Boolean"].indexOf(result) : "promise" in result ? 3 : 4

function isPromise(type: ts.Type, program: ts.Program): type is ts.TypeReference {
  const symbol = type.getSymbol()
  return !!(type.flags & ts.TypeFlags.Object) &&
    !!((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference) &&
    symbol?.getName() === "Promise" &&
    !!symbol.declarations?.some(d => program.isSourceFileDefaultLibrary(d.getSourceFile()))
}

type Inferred = { result: Result } | { problem: string }

// Describe a result type in terms PureScript can represent, or explain why
// it cannot. A JS number never becomes an Int.
function toResult(type: ts.Type, checker: ts.TypeChecker, program: ts.Program, ancestors: readonly ts.Type[] = []): Inferred {
  // A declaration can recursively alias a promise or a union. The wire
  // format describes finite trees, so report the call instead of overflowing.
  if (ancestors.includes(type)) return { problem: "Unsupported recursive result type" }
  const show = () => checker.typeToString(type)
  if (type.flags & ts.TypeFlags.Any) return { problem: "Cannot verify an untyped result (any)" }
  if (type.flags & (ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.Void | ts.TypeFlags.Undefined | ts.TypeFlags.Null)) {
    return { problem: `Unsupported result type '${show()}'` }
  }
  for (const [result, primitive] of [
    ["String", checker.getStringType()],
    ["Number", checker.getNumberType()],
    ["Boolean", checker.getBooleanType()],
  ] as const) {
    if (checker.isTypeAssignableTo(type, primitive)) return { result }
  }
  if (isPromise(type, program)) {
    const [inner] = checker.getTypeArguments(type)
    if (!inner) return { problem: `Cannot read the value type of '${show()}'` }
    const value = toResult(inner, checker, program, [...ancestors, type])
    return "result" in value ? { result: { promise: value.result } } : { problem: `${value.problem} in '${show()}'` }
  }
  if (type.isUnion()) {
    const members: Result[] = []
    for (const member of type.types) {
      const value = toResult(member, checker, program, [...ancestors, type])
      if ("problem" in value) return { problem: `${value.problem} in '${show()}'` }
      if (!members.some(known => JSON.stringify(known) === JSON.stringify(value.result))) members.push(value.result)
    }
    members.sort((a, b) => order(a) - order(b) || JSON.stringify(a).localeCompare(JSON.stringify(b)))
    const [first, second, ...rest] = members
    if (!second) return { result: first! }
    if (!rest.length) return { result: { union: [first!, second] } }
    return { problem: `Unsupported result type '${show()}': at most two alternatives are supported` }
  }
  return { problem: `Unsupported result type '${show()}': expected string, number, boolean, a promise or a union of two` }
}

function callProblems(call: ts.CallExpression, checker: ts.TypeChecker, program: ts.Program): { problems: string[], result?: Result } {
  if (!checker.getResolvedSignature(call)) return { problems: ["Cannot resolve the call"] }
  const problems = argumentProblems(call, checker)
  const inferred = toResult(checker.getTypeAtLocation(call), checker, program)
  return "result" in inferred
    ? { problems, result: inferred.result }
    : { problems: [...problems, inferred.problem] }
}

const options: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  strict: true,
  types: [],
  noEmitOnError: true,
}

// Parse declaration files once per batch. A new batch rereads them, so a
// dependency upgrade between builds is always seen.
function batchHost(): ts.CompilerHost {
  const host = ts.createCompilerHost(options)
  const read = host.getSourceFile
  const cache = new Map<string, ts.SourceFile | undefined>()
  host.getSourceFile = (path, version, ...rest) => {
    const key = `${path}\0${typeof version === "object" ? version.languageVersion : version}`
    if (!cache.has(key)) cache.set(key, read(path, version, ...rest))
    return cache.get(key)
  }
  return host
}

interface Check {
  // TypeScript diagnostics, which cannot be attributed to one entry.
  diagnostics: { code: number, message: string }[]
  // Further problems and the inferred result of each entry, in entry order.
  entries: { problems: string[], result?: Result }[]
  emit(): string
}

// Check and emit one virtual module. Resolve packages beside the eventual
// output, so the check sees the consumer's dependencies rather than ours.
function check(directory: string, entries: readonly Entry[], host: ts.CompilerHost): Check {
  const file = resolve(directory, "__purs_npm.mts")
  const text = entries.map(entry =>
    entry.kind === "import" ? adapter(entry.request, entry.index) : callAdapter(entry.request, entry.index)).join("")
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true)
  const program = ts.createProgram([file], options, {
    ...host,
    getSourceFile: (path, ...rest) => path === file ? source : host.getSourceFile(path, ...rest),
  })
  const diagnostics = ts.getPreEmitDiagnostics(program)
    .map(d => ({ code: d.code, message: ts.flattenDiagnosticMessageText(d.messageText, "\n") }))
  const calls = new Map<string, ts.CallExpression>()
  ;(function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) calls.set(node.expression.text, node)
    ts.forEachChild(node, visit)
  })(source)
  const checker = program.getTypeChecker()
  return {
    diagnostics,
    entries: diagnostics.length ? [] : entries.map(entry => {
      const call = calls.get(targetName(entry))
      if (!call) throw new Error(`The generated call to ${targetName(entry)} is missing`)
      return entry.kind === "import"
        ? { problems: importProblems(call, checker) }
        : callProblems(call, checker, program)
    }),
    emit() {
      let js: string | undefined
      program.emit(source, (_, output) => { js = output })
      if (js === undefined) throw new Error("TypeScript did not emit the import adapter")
      return js
    },
  }
}

const describe = ({ code, message }: { code: number, message: string }) => `TS${code}: ${message}`

/**
 * Check every import and inferred call of one PureScript module and emit a
 * single ES module that exports an adapter for each. Explicit imports export
 * their own name, call number i exports '$npmCall<i>'. Contract failures are
 * returned with the zero-based index of the import or call that caused them;
 * anything else throws.
 */
export function checkBatch(directory: string, request: BatchRequest): CallBatchResult {
  const { imports = [], calls } = request
  const mixed = request.imports !== undefined && calls !== undefined
  const errors: BatchError[] = []
  const fail = (entry: { kind: Entry["kind"], index: number }, message: string) =>
    errors.push(mixed ? { index: entry.index, message, kind: entry.kind } : { index: entry.index, message })
  const valid: Entry[] = []
  const seen = new Set<string>()
  imports.forEach((request, index) => {
    const problems = validate(request, seen)
    seen.add(request.name)
    if (problems.length) problems.forEach(p => fail({ kind: "import", index }, p))
    else valid.push({ kind: "import", index, request: request as NpmImport })
  })
  ;(calls ?? []).forEach((request, index) => {
    const problems = validateCall(request)
    if (problems.length) problems.forEach(p => fail({ kind: "call", index }, p))
    else valid.push({ kind: "call", index, request })
  })
  const host = batchHost()
  const report = (entry: Entry, result: Check["entries"][number] | undefined) =>
    result?.problems.forEach(p => fail(entry, p))
  const rank = (e: BatchError) => e.kind === "call" ? 1 : 0
  const sorted = () => ({ errors: errors.sort((a, b) => rank(a) - rank(b) || a.index - b.index) })
  if (!errors.length) {
    const whole = check(directory, valid, host)
    if (!whole.diagnostics.length) {
      valid.forEach((entry, i) => report(entry, whole.entries[i]))
      if (errors.length) return sorted()
      const js = whole.emit()
      if (calls === undefined) return { js }
      return { js, results: whole.entries.filter((_, i) => valid[i]!.kind === "call").map(e => e.result!) }
    }
  }
  // Check each entry alone, so every diagnostic, including one reported in a
  // package's own declarations, belongs to exactly one import or call.
  for (const entry of valid) {
    const single = check(directory, [entry], host)
    single.diagnostics.forEach(d => fail(entry, describe(d)))
    report(entry, single.entries[0])
  }
  if (!errors.length) throw new Error("The imports and calls are valid alone but fail together")
  return sorted()
}

/**
 * Check every import of one PureScript module and emit a single ES module
 * that exports an adapter for each.
 */
export function checkImports(directory: string, requests: readonly ImportRequest[]): BatchResult {
  return checkBatch(directory, { imports: requests }) as BatchResult
}

export function compileImport(directory: string, binding: NpmImport): string {
  const result = checkImports(directory, [binding])
  if ("js" in result) return result.js
  throw new Error(result.errors.map(e => `${binding.specifier}.${binding.name} ${e.message}`).join("\n"))
}
