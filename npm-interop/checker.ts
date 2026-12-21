import { resolve } from "node:path"
import ts from "typescript"
import type { NpmProject } from "./project.ts"

const types = { Int: "number", Number: "number", Boolean: "boolean", String: "string" } as const
export type Primitive = keyof typeof types
export type JSPrimitive = Exclude<Primitive, "Int">

// An explicit foreign import: curried arguments, then an Effect.
export interface ImportRequest {
  specifier: string
  name: string
  args: readonly Primitive[]
  result: JSPrimitive
}

// An argument of an inferred call. A primitive name is a runtime value, a
// literal is checked as its literal type and a record is a fresh object, so
// excess fields are reported. {ref: i} is the result of earlier call i,
// {invoke: i} its effect, run once each time the enclosing call runs.
export type DataArg =
  | Primitive
  | { literal: boolean | string | number }
  | { record: { readonly [key: string]: DataArg } }
  | { ref: number }
  | { invoke: number }

export type Arg = DataArg | { callback: Callback }

// A top-level PureScript function argument. A null input is inferred from the
// library's callback type, and {param: i} returns the type of input i.
export interface Callback {
  args: readonly (JSPrimitive | null)[]
  result: Primitive | "Unit" | { param: number }
  effect: boolean
}

// The inputs a library passes to callback 'arg' of call 'index'.
export interface CallbackInputs {
  index: number
  arg: number
  args: JSPrimitive[]
}

// A named export of a package, or a method of an earlier call's result.
export type CallRequest = { name: string, args: readonly Arg[] } & (
  | { specifier: string, receiver?: never }
  | { receiver: number, specifier?: never }
)

// What a call returns once its effect runs. Unions have two members, plain
// values first. A closed object of data is copied as a record; any other
// object is an opaque handle, only ever as a call's own result.
export type Result =
  | "String" | "Number" | "Boolean" | "Unit"
  | { promise: Result }
  | { union: [Result, Result] }
  | { record: { [field: string]: Result } }
  | { opaque: number }

// Every call may use references; the worker gates them on 'references'.
export type BatchRequest = { references?: boolean } & (
  | { imports: readonly ImportRequest[], calls?: never }
  | { imports?: readonly ImportRequest[], calls: readonly CallRequest[] }
)

// 'kind' is only set when a request has both imports and calls.
export interface BatchError {
  index: number
  message: string
  kind?: "import" | "call"
}

// 'callbacks' is only present when the batch passes callbacks.
export type CallBatchResult =
  | { js: string, results?: Result[], callbacks?: CallbackInputs[] }
  | { errors: BatchError[] }

type Entry =
  | { kind: "import", index: number, request: ImportRequest }
  | { kind: "call", index: number, request: CallRequest }

export function validateSpecifier(specifier: string): string[] {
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

const identifier = /^[A-Za-z_$][A-Za-z0-9_$]*$/

// Names and specifiers are written into generated code. Import names never
// contain '$', so they cannot collide with generated names.
function validate({ kind, request }: Entry): string[] {
  const { name } = request
  if ("receiver" in request) {
    return identifier.test(name) ? [] : [`Cannot call method '${name}': expected a simple method name`]
  }
  const valid = kind === "import" ? /^[a-z_][A-Za-z0-9_]*$/.test(name) : identifier.test(name) && name !== "default"
  return [...valid ? [] : [`Cannot ${kind} '${name}': expected a simple named export`], ...validateSpecifier(request.specifier)]
}

// Keep the call out of return position so a desired type cannot influence
// generic inference. Only the final thunk may invoke the library.
function importAdapter({ specifier, name, args, result }: ImportRequest, index: number): string {
  const curried = args.map((arg, i) => `(a${i}: ${types[arg]}) => `).join("")
  return `import { ${name} as $npm${index} } from ${JSON.stringify(specifier)}
export const ${name} = ${curried}(): ${types[result]} => {
  const value = $npm${index}(${args.map((_, i) => `a${i}`).join(", ")})
  return value
}
`
}

const callbackResults = { ...types, Unit: "void" } as const

// A callback as PureScript passes it: curried, with a final thunk if
// effectful. An inferred input is a type parameter of its own arrow, so
// applying it to what the library passes instantiates it.
function callbackType({ args, result, effect }: Callback): string {
  const input = (j: number) => {
    const arg = args[j]
    return arg ? types[arg] : `T${j}`
  }
  const returned = typeof result === "object" ? input(result.param) : callbackResults[result]
  const body = effect ? `() => ${returned}` : returned
  if (!args.length) return `(unit: undefined) => ${body}`
  return args.map((arg, j) => `${arg ? "" : `<T${j}>`}(x${j}: ${input(j)}) => `).join("") + body
}

// The JavaScript function the library receives. Passing its inputs on to the
// PureScript function checks them against the declared inputs.
function callbackValue({ args, effect }: Callback, path: string): string {
  const inputs = args.map((_, j) => `x${j}`)
  const applied = inputs.length ? path + inputs.map(x => `(${x})`).join("") : `${path}(undefined)`
  return `(${inputs.join(", ")}) => ${applied}${effect ? "()" : ""}`
}

// A dependency has no result if it failed or already depends on a failure.
function unavailable(arg: Arg, results: ReadonlyMap<number, Result>): boolean {
  if (typeof arg !== "object") return false
  if ("ref" in arg) return !results.has(arg.ref)
  if ("invoke" in arg) return !results.has(arg.invoke)
  return "record" in arg && Object.values(arg.record).some(field => unavailable(field, results))
}

// Field names are bare when they can be, which keeps TypeScript's messages
// readable. '__proto__' in an object literal would set the prototype, so that
// key alone is a computed property.
const property = (name: string) => identifier.test(name) ? name : JSON.stringify(name)
const key = (name: string) => name === "__proto__" ? `["__proto__"]` : property(name)
const field = (path: string, name: string) => `${path}[${JSON.stringify(name)}]`

// The result of call i as TypeScript inferred it.
const resultType = (index: number) => `$npmResult${index}`

// The static type of a curried parameter as PureScript passes it. A reference
// is typed by the earlier adapter, so generic instantiations carry over.
function argType(arg: Arg): string {
  if (typeof arg === "string") return types[arg]
  if ("literal" in arg) return JSON.stringify(arg.literal)
  if ("ref" in arg) return resultType(arg.ref)
  if ("invoke" in arg) return `() => ${resultType(arg.invoke)}`
  if ("callback" in arg) return callbackType(arg.callback)
  const fields = Object.entries(arg.record).map(([name, field]) => `${property(name)}: ${argType(field)}`)
  return `{ ${fields.join("; ")} }`
}

type Effects = { index: number, code: string }[]

// The argument expression. Literals are the checked constants, and a record
// is rebuilt with exactly its checked fields, so TypeScript sees a fresh
// literal and the library never receives a PureScript value it could mutate.
function argValue(arg: Arg, path: string, effects: Effects, copies?: ReadonlyMap<number, Result>): string {
  if (typeof arg === "string") return path
  if ("literal" in arg) return JSON.stringify(arg.literal)
  if ("callback" in arg) return callbackValue(arg.callback, path)
  if ("ref" in arg) {
    // Preserve identity for opaque handles, but pass a fresh copy of data.
    const result = copies?.get(arg.ref)
    return (result && copyValue(result, path)) ?? path
  }
  if ("invoke" in arg) {
    const name = `$npmNested${effects.length}`
    effects.push({ index: arg.invoke, code: `  const ${name} = ${path}()\n` })
    return name
  }
  const fields = Object.entries(arg.record).map(([name, value]) =>
    `${key(name)}: ${argValue(value, field(path, name), effects, copies)}`)
  return `{ ${fields.join(", ")} }`
}

// The probe and the runtime adapter are the same code. Every call is in
// statement position, so no contextual type reaches its inference, and the
// returned value is the one the next call sees, copied on its way out.
function callAdapter(request: CallRequest, index: number, copies?: ReadonlyMap<number, Result>): string {
  const { name, args } = request
  const method = request.receiver !== undefined
  const receiver = `$npmReceiver${index}`
  const params = [
    ...method ? [`(${receiver}: ${resultType(request.receiver)}) => `] : [],
    ...args.map((arg, i) => `(a${i}: ${argType(arg)}) => `),
  ]
  // Nested effects run in batch order, which JSON key order may not follow.
  const effects: Effects = []
  const values = args.map((arg, i) => argValue(arg, `a${i}`, effects, copies)).join(", ")
  const run = effects.sort((a, b) => a.index - b.index).map(e => e.code).join("")
  const copy = copies?.get(index)
  const returned = (copy && copyValue(copy, "value")) ?? "value"
  const result = "ReturnType<".repeat(params.length + 1) + `typeof $npmCall${index}` + ">".repeat(params.length + 1)
  return `${method ? "" : `import { ${name} as $npmCallTarget${index} } from ${JSON.stringify(request.specifier)}\n`}\
export const $npmCall${index} = ${params.join("")}() => {
${run}  const value = ${method ? `${receiver}.${name}` : `$npmCallTarget${index}`}(${values})
  return ${returned}
}
type ${resultType(index)} = ${result}
`
}

// Records reach PureScript as fresh objects with exactly their known fields,
// also inside promises and unions. Undefined if nothing needs copying.
function copyValue(result: Result, value: string): string | undefined {
  // A TS void function may actually return a value. Discard it.
  if (result === "Unit") return "undefined"
  if (typeof result === "string" || "opaque" in result) return undefined
  if ("record" in result) {
    const fields = Object.entries(result.record).map(([name, inner]) =>
      `${key(name)}: ${copyValue(inner, field("v", name)) ?? field("v", name)}`)
    return `((v) => ({ ${fields.join(", ")} }))(${value})`
  }
  if ("promise" in result) {
    const inner = copyValue(result.promise, "v")
    return inner && `${value}.then((v) => ${inner})`
  }
  const [first, second] = result.union.map(member => copyValue(member, "v"))
  if (!first && !second) return undefined
  // Members are sorted primitive, record, promise, and a union never has two
  // records or two promises that need copying, so the second member tells
  // them apart. Data records cannot have callable fields. Checking then
  // also handles promises constructed in another realm.
  const guard = typeof result.union[1] === "object" && "promise" in result.union[1]
    ? 'typeof v?.then === "function"'
    : "typeof v === \"object\" && v !== null"
  return `((v) => ${guard} ? ${second ?? "v"} : ${first ?? "v"})(${value})`
}

const targetName = ({ kind, index, request }: Entry) =>
  kind === "import" ? `$npm${index}` : "receiver" in request ? `$npmReceiver${index}` : `$npmCallTarget${index}`

// Strict TS still accepts an explicit 'any' on either side of the call.
function importProblems(call: ts.CallExpression, checker: ts.TypeChecker): string[] {
  const problems: string[] = []
  if (checker.getTypeAtLocation(call).flags & ts.TypeFlags.Any) problems.push("Cannot verify an untyped result (any)")
  for (const param of checker.getResolvedSignature(call)?.parameters ?? []) {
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
    // A field has no contextual type when its object meets unknown or object,
    // which accept any value without pretending to know its type.
    const expected = checker.getContextualType(expression)
    if (expected && expected.flags & ts.TypeFlags.Any) {
      problems.push(`Cannot verify ${position}: the declaration accepts any`)
      return
    }
    if (!ts.isObjectLiteralExpression(expression)) return
    for (const property of expression.properties) {
      if (!ts.isPropertyAssignment(property)) continue
      const name = ts.isComputedPropertyName(property.name)
        ? (property.name.expression as ts.StringLiteral).text
        : (property.name as ts.StringLiteral | ts.Identifier).text
      visit(property.initializer, `field ${JSON.stringify(name)} of ${position}`)
    }
  }
  call.arguments.forEach((argument, i) => visit(argument, `argument ${i + 1}`))
  return problems
}

const order = (result: Result) =>
  typeof result === "string" ? ["String", "Number", "Boolean"].indexOf(result)
  : "record" in result ? 3 : "promise" in result ? 4 : 5

function isPromise(type: ts.Type, program: ts.Program): type is ts.TypeReference {
  const symbol = type.getSymbol()
  return !!(type.flags & ts.TypeFlags.Object) &&
    !!((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference) &&
    symbol?.getName() === "Promise" &&
    !!symbol.declarations?.some(d => program.isSourceFileDefaultLibrary(d.getSourceFile()))
}

const unsupported = ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.Void | ts.TypeFlags.Undefined | ts.TypeFlags.Null

// String, Number or Boolean if the type is one of them, or narrower.
function primitive(type: ts.Type, checker: ts.TypeChecker): JSPrimitive | undefined {
  if (type.flags & (ts.TypeFlags.Any | unsupported)) return undefined
  const candidates = [["String", checker.getStringType()], ["Number", checker.getNumberType()], ["Boolean", checker.getBooleanType()]] as const
  return candidates.find(([, primitive]) => checker.isTypeAssignableTo(type, primitive))?.[0]
}

type Inferred = { result: Result } | { problem: string }

interface Inference {
  checker: ts.TypeChecker
  program: ts.Program
  // The call whose result this is at the top level, so that a library object
  // can become its opaque handle. Unset inside promises, unions and records.
  call?: number
}

const isObjectType = (type: ts.Type): boolean =>
  !!(type.flags & (ts.TypeFlags.Object | ts.TypeFlags.NonPrimitive)) ||
  (type.isIntersection() && type.types.every(isObjectType))

// Library objects have behaviour or identity that a copy would lose: classes,
// functions, methods and symbol or private keys. PureScript only holds them.
function hasBehaviour(type: ts.Type, checker: ts.TypeChecker): boolean {
  if (type.flags & ts.TypeFlags.NonPrimitive) return true
  if (type.isIntersection()) return type.types.some(member => hasBehaviour(member, checker))
  if ((type.getSymbol()?.flags ?? 0) & ts.SymbolFlags.Class) return true
  if (checker.getSignaturesOfType(type, ts.SignatureKind.Call).length) return true
  if (checker.getSignaturesOfType(type, ts.SignatureKind.Construct).length) return true
  return checker.getPropertiesOfType(type).some(property =>
    !!(property.flags & ts.SymbolFlags.Method) ||
    /^__[@#]/.test(property.getName()) ||
    checker.getSignaturesOfType(checker.getNonNullableType(checker.getTypeOfSymbol(property)), ts.SignatureKind.Call).length > 0)
}

// A closed object of data: every field is required, named by a string and
// itself data. Optional, nullish, any and unknown fields are rejected.
function toRecord(type: ts.Type, inference: Inference, ancestors: readonly ts.Type[]): Inferred {
  const { checker } = inference
  const show = checker.typeToString(type)
  if (checker.getIndexInfosOfType(type).length) {
    return { problem: `Unsupported result type '${show}': records with an index signature are open` }
  }
  const properties = checker.getPropertiesOfType(type)
  if (!properties.length) return { problem: `Unsupported result type '${show}': it has no fields to read` }
  const fields: [string, Result][] = []
  for (const property of properties) {
    const name = property.getName()
    if (property.flags & ts.SymbolFlags.Optional) return { problem: `Unsupported optional field '${name}' in '${show}'` }
    const value = toResult(checker.getTypeOfSymbol(property), inference, [...ancestors, type])
    if ("problem" in value) return { problem: `${value.problem} in field '${name}' of '${show}'` }
    fields.push([name, value.result])
  }
  return { result: { record: Object.fromEntries(fields) } }
}

// Describe a result type in terms PureScript can represent, or explain why
// it cannot. A JS number never becomes an Int.
function toResult(type: ts.Type, inference: Inference, ancestors: readonly ts.Type[] = []): Inferred {
  const { checker, program, call } = inference
  const nested = { checker, program }
  // A declaration can recursively alias a promise or a union. The wire
  // format describes finite trees, so report the call instead of overflowing.
  if (ancestors.includes(type)) return { problem: "Unsupported recursive result type" }
  const show = () => checker.typeToString(type)
  if (type.flags & ts.TypeFlags.Any) return { problem: "Cannot verify an untyped result (any)" }
  if (call !== undefined && type.flags & ts.TypeFlags.Void) return { result: "Unit" }
  if (type.flags & unsupported) return { problem: `Unsupported result type '${show()}'` }
  const plain = primitive(type, checker)
  if (plain) return { result: plain }
  const opaque = (): Inferred | undefined => call === undefined ? undefined : { result: { opaque: call } }
  if (isPromise(type, program)) {
    const [inner] = checker.getTypeArguments(type)
    if (!inner) return { problem: `Cannot read the value type of '${show()}'` }
    if (call !== undefined && inner.flags & ts.TypeFlags.Void) return { result: { promise: "Unit" } }
    const value = toResult(inner, nested, [...ancestors, type])
    return "result" in value ? { result: { promise: value.result } } : { problem: `${value.problem} in '${show()}'` }
  }
  if (type.isUnion()) {
    const members: Result[] = []
    let problem: string | undefined
    for (const member of type.types) {
      const value = toResult(member, nested, [...ancestors, type])
      if ("problem" in value) {
        problem = `${value.problem} in '${show()}'`
        break
      }
      if (!members.some(known => JSON.stringify(known) === JSON.stringify(value.result))) members.push(value.result)
    }
    if (!problem) {
      members.sort((a, b) => order(a) - order(b) || JSON.stringify(a).localeCompare(JSON.stringify(b)))
      const [first, second, ...rest] = members
      if (first && !second) return { result: first }
      if (rest.length || !first || !second) {
        problem = `Unsupported result type '${show()}': at most two alternatives are supported`
      } else if (order(first) === order(second) && order(first) > 2 && (copyValue(first, "v") || copyValue(second, "v"))) {
        problem = `Unsupported result type '${show()}': its alternatives cannot be told apart at runtime`
      } else {
        return { result: { union: [first, second] } }
      }
    }
    // A union of objects, such as a library's tagged results, stays whole.
    return type.types.every(isObjectType) ? opaque() ?? { problem } : { problem }
  }
  if (isObjectType(type)) {
    if (hasBehaviour(type, checker)) {
      return opaque() ?? { problem: `Cannot return the library object '${show()}' inside a result; only a call's own result can be opaque` }
    }
    return toRecord(type, nested, ancestors)
  }
  return { problem: `Unsupported result type '${show()}': expected string, number, boolean, a promise or a union of two` }
}

// Every top-level arrow of a call is a callback. TypeScript has typed its
// parameters from the library's callback type, and passing them to the
// PureScript function has checked them against declared inputs. What is
// left: inputs the library may omit, and inputs PureScript cannot hold.
function callbackProblems(call: ts.CallExpression, checker: ts.TypeChecker, index: number) {
  const problems: string[] = []
  const callbacks: CallbackInputs[] = []
  call.arguments.forEach((argument, arg) => {
    if (!ts.isArrowFunction(argument)) return
    const position = `the callback in argument ${arg + 1}`
    const contextual = checker.getContextualType(argument)
    const signatures = contextual ? checker.getSignaturesOfType(checker.getNonNullableType(contextual), ts.SignatureKind.Call) : []
    const [signature] = signatures
    if (!signature || signatures.length > 1) {
      problems.push(`Cannot check ${position}: the declaration does not give it a single function type`)
      return
    }
    const declared = signature.parameters.map(p => p.valueDeclaration)
    const rest = declared.findIndex(d => !!d && ts.isParameter(d) && !!d.dotDotDotToken)
    const inputs: JSPrimitive[] = []
    argument.parameters.forEach((parameter, j) => {
      const declaration = declared[j]
      const input = `Input ${j + 1} of ${position}`
      if (rest >= 0 && j >= rest) {
        problems.push(`${input} comes from a rest parameter, so the library may not pass it`)
      } else if (!declaration || !ts.isParameter(declaration)) {
        problems.push(`${input} is not passed by the library`)
      } else if (checker.isOptionalParameter(declaration)) {
        problems.push(`${input} is optional, so the library may not pass it`)
      } else {
        const type = checker.getTypeAtLocation(parameter)
        const found = primitive(type, checker)
        if (found) inputs.push(found)
        else if (type.flags & ts.TypeFlags.Any) problems.push(`${input}: the library passes any`)
        else problems.push(`${input}: unsupported type '${checker.typeToString(type)}': expected string, number or boolean`)
      }
    })
    if (inputs.length === argument.parameters.length) callbacks.push({ index, arg, args: inputs })
  })
  return { problems, callbacks }
}

export const options: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  strict: true,
  types: [],
  noEmitOnError: true,
}

// Associate TypeScript diagnostics with the adapter that generated them.
// A bad call should cost one program, just like a successful batch.
export function checkBatch(
  directory: string,
  request: BatchRequest,
  project: NpmProject,
  onChecked?: (program: ts.Program) => void,
): CallBatchResult {
  const { imports = [], calls } = request
  const entries: Entry[] = [
    ...imports.map((request, index) => ({ kind: "import" as const, index, request })),
    ...(calls ?? []).map((request, index) => ({ kind: "call" as const, index, request })),
  ]
  const problems = entries.map(validate)
  const file = resolve(directory, "__purs_npm.mts")
  const generate = (entry: Entry, copies?: ReadonlyMap<number, Result>) => entry.kind === "import"
    ? importAdapter(entry.request, entry.index) : callAdapter(entry.request, entry.index, copies)
  const parts = entries.map((entry, i) => problems[i]!.length ? "" : generate(entry))
  const source = ts.createSourceFile(file, parts.join(""), ts.ScriptTarget.ES2022, true)
  const program = project.createProgram(file, source, options)
  let end = 0
  const ends = parts.map(part => end += part.length)
  const external = new Map<string, ts.Program>()
  for (const diagnostic of ts.getPreEmitDiagnostics(program)) {
    const message = `TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`
    if (diagnostic.file === source && diagnostic.start !== undefined) {
      const start = diagnostic.start
      const index = ends.findIndex(stop => stop > start)
      problems[index < 0 ? problems.length - 1 : index]!.push(message)
      continue
    }
    // A declaration itself is broken. Only in this case do we need to
    // isolate packages to see which imports pulled that file into scope.
    const path = diagnostic.file?.fileName
    const owners = problems.filter((_, i) => {
      if (!path || entries.length === 1) return true
      const { request } = entries[i]!
      if (!("specifier" in request) || !parts[i]) return false
      const { specifier } = request
      if (!external.has(specifier)) {
        const probe = ts.createSourceFile(file, `import * as pkg from ${JSON.stringify(specifier)}`, ts.ScriptTarget.ES2022)
        external.set(specifier, project.createProgram(file, probe, options))
      }
      return !!external.get(specifier)!.getSourceFile(path)
    })
    // A module-wide diagnostic must still fail the batch.
    for (const messages of owners.length ? owners : problems) messages.push(message)
  }

  const resolution = new Map(project.resolutionErrors(program, source).map(e => [e.specifier, e.message]))
  const targets = new Map<string, ts.CallExpression>()
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.expression : node.expression
      if (ts.isIdentifier(callee)) targets.set(callee.text, node)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  const checker = program.getTypeChecker()
  const results = new Map<number, Result>()
  const callbacks: CallbackInputs[] = []
  const errors: BatchError[] = []
  const mixed = request.imports !== undefined && calls !== undefined
  entries.forEach((entry, i) => {
    const { index, kind } = entry
    // Dependencies always precede their users. Skip cascades from a failed call.
    if (kind === "call" && (("receiver" in entry.request && !results.has(entry.request.receiver)) ||
      entry.request.args.some(arg => unavailable(arg, results)))) return
    const messages = problems[i]!
    const problem = "specifier" in entry.request && resolution.get(entry.request.specifier)
    if (!messages.length && problem) messages.push(problem)
    if (!messages.length) {
      const call = targets.get(targetName(entry))!
      if (kind === "import") messages.push(...importProblems(call, checker))
      else {
        const context = callbackProblems(call, checker, index)
        messages.push(...argumentProblems(call, checker), ...context.problems)
        callbacks.push(...context.callbacks)
        const inferred = toResult(checker.getTypeAtLocation(call), { checker, program, call: index })
        if ("problem" in inferred) messages.push(inferred.problem)
        else if (!messages.length) results.set(index, inferred.result)
      }
    }
    for (const message of messages) errors.push(mixed ? { index, message, kind } : { index, message })
  })
  if (errors.length) return { errors }
  const output = entries.map(entry => generate(entry, results)).join("")
  const js = ts.transpileModule(output, { compilerOptions: options, fileName: file }).outputText
  onChecked?.(program)
  if (!calls) return { js }
  return { js, results: [...results.values()], ...callbacks.length ? { callbacks } : {} }
}
