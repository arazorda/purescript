import { resolve } from "node:path"
import ts from "typescript"
import type { NpmProject } from "./project.ts"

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
//
// With references, an argument can also be the result of an earlier call of
// the batch: {ref: i} is a value PureScript already has, {invoke: i} is the
// effect of call i, which runs exactly once when the enclosing call runs.
export type Arg =
  | string
  | { literal: boolean | string | number }
  | { record: { readonly [key: string]: Arg } }
  | { ref: number }
  | { invoke: number }
  | { callback: Callback }

// A PureScript function passed as a top-level argument, with references. Each
// input is a primitive or null, which PureScript leaves to TypeScript to infer
// from the library's callback type. The result can be the type of input i
// ({param: i}, as in x -> x), and Unit only when the callback is effectful.
// An effectful callback with no inputs is Unit -> Effect t in PureScript.
export interface Callback {
  args: readonly (string | null)[]
  result: string | { param: number }
  effect: boolean
}

// The inputs a library passes to a callback, once inferred and checked.
export interface CallbackInputs {
  index: number
  arg: number
  args: ("String" | "Number" | "Boolean")[]
}

// A named export of a package, or with references a method of the result of
// an earlier call, which stays its receiver.
export type CallRequest =
  | { specifier: string, name: string, args: readonly Arg[] }
  | { receiver: number, name: string, args: readonly Arg[] }

// What a call returns once its effect runs. Unions have exactly two members,
// with plain values before promises. With references, a closed object of
// data becomes a record, copied field by field, and any other object is an
// opaque handle named by the call that made it, only ever at the top level.
export type Result =
  | "String" | "Number" | "Boolean" | "Unit"
  | { promise: Result }
  | { union: [Result, Result] }
  | { record: { [field: string]: Result } }
  | { opaque: number }

export interface BatchRequest {
  imports?: readonly ImportRequest[]
  calls?: readonly CallRequest[]
  // Enables references, receivers, records and opaque results. Without it a
  // batch is checked and emitted exactly as before.
  references?: boolean
}

// 'kind' is only set when a request has both imports and calls, so a request
// of one kind keeps the milestone 1 error shape.
export interface BatchError extends ImportError {
  kind?: "import" | "call"
}

// 'callbacks' is only present when the batch passes callbacks, with an entry
// for every callback in call and argument order.
export type CallBatchResult =
  | { js: string, results?: Result[], callbacks?: CallbackInputs[] }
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

function isReference(arg: Arg): arg is { ref: number } | { invoke: number } {
  return typeof arg === "object" && arg !== null && ("ref" in arg || "invoke" in arg)
}

const referenced = (arg: { ref: number } | { invoke: number }) => "ref" in arg ? arg.ref : arg.invoke

function isCallback(arg: Arg): arg is { callback: Callback } {
  return typeof arg === "object" && arg !== null && "callback" in arg
}

const callbackInputs = ["String", "Number", "Boolean"]
const callbackResults: Record<string, string> = { String: "string", Number: "number", Int: "number", Boolean: "boolean", Unit: "void" }

function validateCallback(callback: Callback, position: string, scope: Scope, topLevel: boolean): string[] {
  if (!scope.references) return [`The callback in ${position} needs a request with "references": true`]
  if (!topLevel) return [`Unsupported callback in ${position}: callbacks must be top-level arguments`]
  const problems: string[] = []
  const { args, result, effect } = callback
  args.forEach((input, j) => {
    if (input === "Int") {
      problems.push(`Unsupported input ${j + 1} of the callback in ${position}: a JavaScript number does not guarantee an Int; use Number`)
    } else if (input !== null && !callbackInputs.includes(input)) {
      problems.push(`Unsupported input ${j + 1} of the callback in ${position}: expected String, Number, Boolean or an inferred type, not '${input}'`)
    }
  })
  if (typeof result === "object") {
    if (!Number.isInteger(result.param) || result.param < 0 || result.param >= args.length) {
      problems.push(`The result of the callback in ${position} names input ${JSON.stringify(result.param)}, which it does not have`)
    }
  } else if (result === "Unit") {
    if (!effect) problems.push(`The callback in ${position} can only return Unit from an effect`)
  } else if (!Object.hasOwn(callbackResults, result)) {
    problems.push(`Unsupported result of the callback in ${position}: '${result}'`)
  }
  if (!args.length && !effect) {
    problems.push(`The callback in ${position} has no inputs, so it must be an effect of Unit`)
  }
  return problems
}

// The TypeScript type of a callback as PureScript passes it: curried, with a
// final thunk if effectful. An inferred input is a type parameter of its own
// arrow, so applying the PureScript function to what the library passes
// instantiates it, and {param: i} returns that same type.
function callbackType({ args, result, effect }: Callback): string {
  const input = (j: number) => args[j] === null ? `T${j}` : types[args[j] as Primitive]
  const returned = typeof result === "object" ? input(result.param) : callbackResults[result]!
  const body = effect ? `() => ${returned}` : returned
  if (!args.length) return `(unit: undefined) => ${body}`
  return args.map((arg, j) => `${arg === null ? `<T${j}>` : ""}(x${j}: ${input(j)}) => `).join("") + body
}

// The JavaScript function the library receives. Its inputs are typed by the
// library's callback type, and passing them on to the PureScript function
// checks each against the declared input. An effect runs once per invocation.
function callbackValue({ args, effect }: Callback, path: string): string {
  const inputs = args.map((_, j) => `x${j}`)
  const applied = inputs.length ? `${path}${inputs.map(x => `(${x})`).join("")}` : `${path}(undefined)`
  return `(${inputs.join(", ")}) => ${applied}${effect ? "()" : ""}`
}

function isMethod(request: CallRequest): request is { receiver: number, name: string, args: readonly Arg[] } {
  return "receiver" in request
}

// Where the calls of a batch may point: only to earlier calls, and only when
// the request opted into references.
interface Scope {
  references: boolean
  index: number
}

function validateIndex(target: unknown, what: string, scope: Scope): string[] {
  if (!scope.references) return [`${what} needs a request with "references": true`]
  if (typeof target !== "number" || !Number.isInteger(target) || target < 0 || target >= scope.index) {
    return [`${what} must name an earlier call, not ${JSON.stringify(target)}`]
  }
  return []
}

function validateArg(arg: Arg, position: string, scope: Scope, topLevel = false): string[] {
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
      validateArg(field, `field ${JSON.stringify(key)} of ${position}`, scope))
  }
  if (isReference(arg)) return validateIndex(referenced(arg), `The reference in ${position}`, scope)
  if (isCallback(arg)) return validateCallback(arg.callback, position, scope, topLevel)
  return [`Unsupported ${position}: expected a primitive type, a literal or a record`]
}

const identifier = /^[A-Za-z_$][A-Za-z0-9_$]*$/

function validateCall(request: CallRequest, scope: Scope): string[] {
  const problems: string[] = []
  const { name, args } = request
  if (isMethod(request)) {
    problems.push(...validateIndex(request.receiver, "The receiver", scope))
    if (!identifier.test(name)) problems.push(`Cannot call method '${name}': expected a simple method name`)
  } else {
    // The export name only appears as the imported name of an aliased import,
    // so JavaScript keywords are fine; 'default' is not a named export.
    if (!identifier.test(name) || name === "default") {
      problems.push(`Cannot call '${name}': expected a simple named export`)
    }
    problems.push(...validateSpecifier(request.specifier))
  }
  args.forEach((arg, i) => problems.push(...validateArg(arg, `argument ${i + 1}`, scope, true)))
  return problems
}

// The earlier calls that a call needs, directly.
function dependencies(request: CallRequest): number[] {
  const found = new Set<number>()
  if (isMethod(request)) found.add(request.receiver)
  const visit = (arg: Arg): void => {
    if (isReference(arg)) found.add(referenced(arg))
    else if (isRecord(arg)) Object.values(arg.record).forEach(visit)
  }
  request.args.forEach(visit)
  return [...found]
}

// Field names are written bare when they can be, which keeps TypeScript's
// messages readable, and quoted otherwise. A '__proto__' key in an object
// literal would set the prototype instead of a field, so that key alone is
// written as a computed property.
const property = (name: string) => identifier.test(name) ? name : JSON.stringify(name)
const key = (name: string) => name === "__proto__" ? `["__proto__"]` : property(name)
const field = (path: string, name: string) => `${path}[${JSON.stringify(name)}]`

// The static type of a curried parameter as PureScript passes it. A reference
// is typed by the earlier adapter, so generic instantiations carry over.
function argType(arg: Arg): string {
  if (typeof arg === "string") return types[arg as Primitive]
  if (isLiteral(arg)) return JSON.stringify(arg.literal)
  if (isReference(arg)) return "ref" in arg ? resultType(arg.ref) : `() => ${resultType(arg.invoke)}`
  if (isCallback(arg)) return callbackType(arg.callback)
  const fields = Object.entries(arg.record).map(([name, field]) => `${property(name)}: ${argType(field)}`)
  return `{ ${fields.join("; ")} }`
}

interface ArgumentContext {
  effects: { index: number, code: string }[]
  results?: ReadonlyMap<number, Result>
}

// The argument expression. Literals are the checked constants rather than the
// passed value, and a record is rebuilt with exactly its checked fields, so
// TypeScript sees a fresh literal and the library never receives a shared
// PureScript value it could mutate. An invoked effect runs here, inside the
// enclosing thunk, once per run.
function argValue(arg: Arg, path: string, context?: ArgumentContext): string {
  if (typeof arg === "string") return path
  if (isLiteral(arg)) return JSON.stringify(arg.literal)
  if (isCallback(arg)) return callbackValue(arg.callback, path)
  if (isReference(arg)) {
    if (!context) throw new Error("A nested call requires reference mode")
    if ("ref" in arg) {
      // A prior result may also be in use by PureScript. Preserve identity
      // for opaque handles, but pass a fresh deep copy of data records.
      const result = context.results?.get(arg.ref)
      return result ? copyValue(result, path) ?? path : path
    }
    const { effects } = context
    const name = `$npmNested${effects.length}`
    effects.push({ index: arg.invoke, code: `  const ${name} = ${path}()\n` })
    return name
  }
  const fields = Object.entries(arg.record).map(([name, value]) =>
    `${key(name)}: ${argValue(value, field(path, name), context)}`)
  return `{ ${fields.join(", ")} }`
}

// The probe and the runtime adapter are the same code: the inferred type of
// the delayed call is the result. Nothing runs during inference.
function callAdapter(request: CallRequest, index: number): string {
  const { name, args } = request as { specifier: string, name: string, args: readonly Arg[] }
  const target = `$npmCallTarget${index}`
  const params = args.map((arg, i) => `(a${i}: ${argType(arg)}) => `).join("")
  const values = args.map((arg, i) => argValue(arg, `a${i}`)).join(", ")
  return `import { ${name} as ${target} } from ${JSON.stringify((request as { specifier: string }).specifier)}
export const $npmCall${index} = ${params}() => ${target}(${values})
`
}

// The result of call i as TypeScript inferred it: the adapter applied to all
// of its curried parameters and then run.
const resultType = (index: number) => `$npmResult${index}`

// With references every call is in statement position, so no contextual type
// reaches its inference, and the returned value is the one the next call sees.
// The emitted module may copy the value on its way out; see copyValue.
function referenceAdapter(request: CallRequest, index: number, results?: ReadonlyMap<number, Result>): string {
  const copy = results?.get(index)
  const { name, args } = request
  const receiver = `$npmReceiver${index}`
  const params = [
    ...isMethod(request) ? [`(${receiver}: ${resultType(request.receiver)}) => `] : [],
    ...args.map((arg, i) => `(a${i}: ${argType(arg)}) => `),
  ]
  // Batch indexes follow source traversal. JSON object keys can arrive in
  // a different order, so evaluate nested effects by index inside the thunk.
  const context: ArgumentContext = { effects: [], results }
  const values = args.map((arg, i) => argValue(arg, `a${i}`, context)).join(", ")
  const run = context.effects.sort((a, b) => a.index - b.index).map(e => e.code).join("")
  const target = isMethod(request) ? `${receiver}.${name}` : `$npmCallTarget${index}`
  const returned = copy ? copyValue(copy, "value") ?? "value" : "value"
  const result = "ReturnType<".repeat(params.length + 1) + `typeof $npmCall${index}` + ">".repeat(params.length + 1)
  return `${isMethod(request) ? "" : `import { ${name} as ${target} } from ${JSON.stringify(request.specifier)}\n`}\
export const $npmCall${index} = ${params.join("")}() => {
${run}  const value = ${target}(${values})
  return ${returned}
}
type ${resultType(index)} = ${result}
`
}

// Records reach PureScript as fresh objects with exactly their known fields,
// also inside promises and unions. Returns undefined if nothing needs copying.
function copyValue(result: Result, value: string): string | undefined {
  // A TS void function may actually return a value. Discard it at the boundary.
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
  const copies = result.union.map(member => copyValue(member, "v"))
  if (!copies.some(Boolean)) return undefined
  // Members are sorted primitive, record, promise, and a union never has two
  // records or two promises that need copying, so testing the second member
  // tells them apart: a promise is a Promise, a record the only object.
  const second = result.union[1]
  const guard = typeof second !== "string" && "promise" in second
    ? "v instanceof Promise"
    : "typeof v === \"object\" && v !== null"
  return `((v) => ${guard} ? ${copies[1] ?? "v"} : ${copies[0] ?? "v"})(${value})`
}

type Entry =
  | { kind: "import", index: number, request: NpmImport }
  | { kind: "call", index: number, request: CallRequest }

const targetName = (entry: Entry) =>
  entry.kind === "import" ? `$npm${entry.index}`
  : isMethod(entry.request) ? `$npmReceiver${entry.index}`
  : `$npmCallTarget${entry.index}`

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
    // A field has no contextual type when its object meets unknown or object,
    // which accept any value without pretending to know its type.
    const expected = checker.getContextualType(expression)
    if (expected && expected.flags & ts.TypeFlags.Any) {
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
  typeof result === "string" ? ["String", "Number", "Boolean"].indexOf(result)
  : "record" in result ? 3 : "promise" in result ? 4 : 5

const needsCopy = (result: Result) => copyValue(result, "v") !== undefined

function isPromise(type: ts.Type, program: ts.Program): type is ts.TypeReference {
  const symbol = type.getSymbol()
  return !!(type.flags & ts.TypeFlags.Object) &&
    !!((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference) &&
    symbol?.getName() === "Promise" &&
    !!symbol.declarations?.some(d => program.isSourceFileDefaultLibrary(d.getSourceFile()))
}

type Inferred = { result: Result } | { problem: string }

interface Inference {
  checker: ts.TypeChecker
  program: ts.Program
  references: boolean
  // The call whose result this is at the top level, so that a library object
  // can become its opaque handle. Unset inside promises, unions and records.
  call?: number
}

const isObjectType = (type: ts.Type) =>
  !!(type.flags & (ts.TypeFlags.Object | ts.TypeFlags.NonPrimitive)) ||
  (type.isIntersection() && type.types.every(isObjectType))

// Library objects have behaviour or identity that a copy would lose: classes,
// functions, methods and symbol or private keys. PureScript only holds them.
function hasBehaviour(type: ts.Type, checker: ts.TypeChecker): boolean {
  if (type.flags & ts.TypeFlags.NonPrimitive) return true
  if (type.isIntersection()) return type.types.some(member => hasBehaviour(member, checker))
  if (type.getSymbol()?.flags! & ts.SymbolFlags.Class) return true
  if (checker.getSignaturesOfType(type, ts.SignatureKind.Call).length) return true
  if (checker.getSignaturesOfType(type, ts.SignatureKind.Construct).length) return true
  return checker.getPropertiesOfType(type).some(property =>
    !!(property.flags & ts.SymbolFlags.Method) ||
    /^__[@#]/.test(property.getName()) ||
    checker.getSignaturesOfType(checker.getNonNullableType(checker.getTypeOfSymbol(property)), ts.SignatureKind.Call).length > 0)
}

// A closed object of data: every field is required, named by a string and
// itself data. Optional, nullish, any and unknown fields are rejected rather
// than guessed.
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
    if (property.flags & ts.SymbolFlags.Optional) {
      return { problem: `Unsupported optional field '${name}' in '${show}'` }
    }
    const value = toResult(checker.getTypeOfSymbol(property), inference, [...ancestors, type])
    if ("problem" in value) return { problem: `${value.problem} in field '${name}' of '${show}'` }
    fields.push([name, value.result])
  }
  return { result: { record: Object.fromEntries(fields) } }
}

// Describe a result type in terms PureScript can represent, or explain why
// it cannot. A JS number never becomes an Int.
function toResult(type: ts.Type, inference: Inference, ancestors: readonly ts.Type[] = []): Inferred {
  const { checker, program } = inference
  const { references } = inference
  const nested = { ...inference, call: undefined }
  // A declaration can recursively alias a promise or a union. The wire
  // format describes finite trees, so report the call instead of overflowing.
  if (ancestors.includes(type)) return { problem: "Unsupported recursive result type" }
  const show = () => checker.typeToString(type)
  if (type.flags & ts.TypeFlags.Any) return { problem: "Cannot verify an untyped result (any)" }
  if (references && inference.call !== undefined && (type.flags & ts.TypeFlags.Void)) return { result: "Unit" }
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
  const opaque = (): Inferred | undefined =>
    inference.call === undefined ? undefined : { result: { opaque: inference.call } }
  if (isPromise(type, program)) {
    const [inner] = checker.getTypeArguments(type)
    if (!inner) return { problem: `Cannot read the value type of '${show()}'` }
    if (references && inference.call !== undefined && (inner.flags & ts.TypeFlags.Void)) {
      return { result: { promise: "Unit" } }
    }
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
      if (!second) return { result: first! }
      if (rest.length) {
        problem = `Unsupported result type '${show()}': at most two alternatives are supported`
      } else if (references && order(first!) === order(second) && order(first!) > 2 && (needsCopy(first!) || needsCopy(second))) {
        problem = `Unsupported result type '${show()}': its alternatives cannot be told apart at runtime`
      } else {
        return { result: { union: [first!, second] } }
      }
    }
    // A union of objects, such as a library's tagged results, stays whole.
    return type.types.every(isObjectType) ? opaque() ?? { problem } : { problem }
  }
  if (references && isObjectType(type)) {
    if (hasBehaviour(type, checker)) {
      return opaque() ?? { problem: `Cannot return the library object '${show()}' inside a result; only a call's own result can be opaque` }
    }
    return toRecord(type, nested, ancestors)
  }
  return { problem: `Unsupported result type '${show()}': expected string, number, boolean, a promise or a union of two` }
}

// The input a library passes to a callback, as PureScript can receive it.
function callbackInput(type: ts.Type, checker: ts.TypeChecker): CallbackInputs["args"][number] | string {
  const show = checker.typeToString(type)
  if (type.flags & ts.TypeFlags.Any) return "the library passes any"
  if (type.flags & (ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.Void | ts.TypeFlags.Undefined | ts.TypeFlags.Null)) {
    return `unsupported type '${show}'`
  }
  for (const [input, primitive] of [
    ["String", checker.getStringType()],
    ["Number", checker.getNumberType()],
    ["Boolean", checker.getBooleanType()],
  ] as const) {
    if (checker.isTypeAssignableTo(type, primitive)) return input
  }
  return `unsupported type '${show}': expected string, number or boolean`
}

// Every top-level arrow of a call with references is a callback. TypeScript
// has typed its parameters from the library's callback type, and passing them
// to the PureScript function has checked them against declared inputs. What
// is left: inputs the library may omit, and inputs PureScript cannot hold.
function callbackProblems(call: ts.CallExpression, checker: ts.TypeChecker, index: number) {
  const problems: string[] = []
  const callbacks: CallbackInputs[] = []
  call.arguments.forEach((argument, arg) => {
    if (!ts.isArrowFunction(argument)) return
    const position = `the callback in argument ${arg + 1}`
    const contextual = checker.getContextualType(argument)
    const signatures = contextual
      ? checker.getSignaturesOfType(checker.getNonNullableType(contextual), ts.SignatureKind.Call)
      : []
    if (signatures.length !== 1) {
      problems.push(`Cannot check ${position}: the declaration does not give it a single function type`)
      return
    }
    const declared = signatures[0]!.parameters.map(p => p.valueDeclaration)
    const rest = declared.findIndex(d => !!d && ts.isParameter(d) && !!d.dotDotDotToken)
    const inputs: CallbackInputs["args"] = []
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
        const type = callbackInput(checker.getTypeAtLocation(parameter), checker)
        if (callbackInputs.includes(type)) inputs.push(type as CallbackInputs["args"][number])
        else problems.push(`${input}: ${type}`)
      }
    })
    if (inputs.length === argument.parameters.length) callbacks.push({ index, arg, args: inputs })
  })
  return { problems, callbacks }
}

function callProblems(call: ts.CallExpression, inference: Inference): { problems: string[], result?: Result, callbacks?: CallbackInputs[] } {
  const { checker } = inference
  if (!checker.getResolvedSignature(call)) return { problems: ["Cannot resolve the call"] }
  const problems = argumentProblems(call, checker)
  const callbacks = inference.references && inference.call !== undefined
    ? callbackProblems(call, checker, inference.call)
    : undefined
  if (callbacks) problems.push(...callbacks.problems)
  const inferred = toResult(checker.getTypeAtLocation(call), inference)
  const found = callbacks?.callbacks.length ? { callbacks: callbacks.callbacks } : {}
  return "result" in inferred
    ? { problems, result: inferred.result, ...found }
    : { problems: [...problems, inferred.problem] }
}

export const options: ts.CompilerOptions = {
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
  program: ts.Program
  // TypeScript diagnostics, which cannot be attributed to one entry.
  diagnostics: { code: number, message: string }[]
  // Further problems and the inferred result of each entry, in entry order.
  entries: { problems: string[], result?: Result, callbacks?: CallbackInputs[] }[]
  emit(): string
}

// Check and emit one virtual module. Resolve packages beside the eventual
// output, so the check sees the consumer's dependencies rather than ours.
function check(directory: string, entries: readonly Entry[], host: ts.CompilerHost | NpmProject, references: boolean): Check {
  const file = resolve(directory, "__purs_npm.mts")
  const generate = (copies?: ReadonlyMap<number, Result>) => entries.map(entry =>
    entry.kind === "import" ? adapter(entry.request, entry.index)
    : references ? referenceAdapter(entry.request, entry.index, copies)
    : callAdapter(entry.request, entry.index)).join("")
  const source = ts.createSourceFile(file, generate(), ts.ScriptTarget.ES2022, true)
  const program = "createProgram" in host ? host.createProgram(file, source, options) : ts.createProgram([file], options, {
    ...host,
    getSourceFile: (path, ...rest) => path === file ? source : host.getSourceFile(path, ...rest),
  })
  const diagnostics = ts.getPreEmitDiagnostics(program)
    .map(d => ({ code: d.code, message: ts.flattenDiagnosticMessageText(d.messageText, "\n") }))
  // Resolution failures identify their own import, unlike TypeScript
  // diagnostics. Avoid rechecking an entire batch one call at a time.
  const resolutionErrors = new Map<string, string>()
  if (!diagnostics.length && "resolutionErrors" in host) {
    for (const { specifier, message } of host.resolutionErrors(program, source)) {
      resolutionErrors.set(specifier, message)
    }
  }
  const calls = new Map<string, ts.CallExpression>()
  ;(function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.expression : node.expression
      if (ts.isIdentifier(callee)) calls.set(callee.text, node)
    }
    ts.forEachChild(node, visit)
  })(source)
  const checker = program.getTypeChecker()
  const results = diagnostics.length ? [] : entries.map(entry => {
    if ("specifier" in entry.request) {
      const error = resolutionErrors.get(entry.request.specifier)
      if (error) return { problems: [error] }
    }
    const call = calls.get(targetName(entry))
    if (!call) throw new Error(`The generated call to ${targetName(entry)} is missing`)
    if (entry.kind === "import") return { problems: importProblems(call, checker) }
    return callProblems(call, { checker, program, references, call: entry.index })
  })
  return {
    diagnostics,
    program,
    entries: results,
    emit() {
      if (references) {
        // The checked module with copies of record results. Copies only read
        // the fields of the checked type, so they need no second check.
        const copies = new Map<number, Result>()
        entries.forEach((entry, i) => {
          const result = results[i]?.result
          if (entry.kind === "call" && result) copies.set(entry.index, result)
        })
        return ts.transpileModule(generate(copies), { compilerOptions: options, fileName: file }).outputText
      }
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
export function checkBatch(
  directory: string,
  request: BatchRequest,
  project?: NpmProject,
  onChecked?: (program: ts.Program) => void,
): CallBatchResult {
  const { imports = [], calls } = request
  const references = request.references === true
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
    const problems = validateCall(request, { references, index })
    if (problems.length) problems.forEach(p => fail({ kind: "call", index }, p))
    else valid.push({ kind: "call", index, request })
  })
  const host = project ?? batchHost()
  const report = (entry: Entry, result: Check["entries"][number] | undefined) =>
    result?.problems.forEach(p => fail(entry, p))
  const rank = (e: BatchError) => e.kind === "call" ? 1 : 0
  const sorted = () => ({ errors: errors.sort((a, b) => rank(a) - rank(b) || a.index - b.index) })
  if (!errors.length) {
    const whole = check(directory, valid, host, references)
    if (!whole.diagnostics.length) {
      valid.forEach((entry, i) => report(entry, whole.entries[i]))
      if (errors.length) return sorted()
      const js = whole.emit()
      // Only a successful whole batch can be reused. Diagnostic probes may
      // have resolved just a subset of this module's imports.
      onChecked?.(whole.program)
      if (calls === undefined) return { js }
      const results = whole.entries.filter((_, i) => valid[i]!.kind === "call").map(e => e.result!)
      const callbacks = whole.entries.flatMap(e => e.callbacks ?? [])
      return callbacks.length ? { js, results, callbacks } : { js, results }
    }
  }
  // Check each entry alone, with the earlier calls it depends on, so every
  // diagnostic, including one reported in a package's own declarations,
  // belongs to exactly one import or call. A call that depends on a failed
  // call is not checked: its own errors would only repeat the cause.
  const failed = new Set<number>((calls ?? []).map((_, i) => i).filter(i => !valid.some(e => e.kind === "call" && e.index === i)))
  const byIndex = new Map(valid.flatMap(e => e.kind === "call" ? [[e.index, e] as const] : []))
  for (const entry of valid) {
    const closure = new Set<number>()
    const collect = (index: number): void => {
      for (const dependency of dependencies(calls![index]!)) {
        if (!closure.has(dependency)) {
          closure.add(dependency)
          collect(dependency)
        }
      }
    }
    if (entry.kind === "call") collect(entry.index)
    if ([...closure].some(i => failed.has(i))) {
      failed.add(entry.index)
      continue
    }
    const context = [...closure].sort((a, b) => a - b).map(i => byIndex.get(i)!)
    const single = check(directory, [...context, entry], host, references)
    const before = errors.length
    single.diagnostics.forEach(d => fail(entry, describe(d)))
    report(entry, single.entries[context.length])
    if (entry.kind === "call" && errors.length > before) failed.add(entry.index)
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
