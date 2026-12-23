import ts from "typescript"
import type { Inputs } from "./cache.ts"
import { messageOf, type NpmProject, packageProblem, resolveAtRuntime } from "./project.ts"
import type { Arg, Call, Checked, Failed, Helper, JSPrimitive, Output, Type } from "./protocol.ts"

const primitives = { Int: "number", Number: "number", String: "string", Boolean: "boolean" } as const
const helperOrder: Helper[] = ["eitherOut", "eitherIn", "maybeOut", "maybeIn"]
const helperParams: Record<Helper, string> = {
  eitherOut: "$left => $right => ",
  eitherIn: "$either => ",
  maybeOut: "$nothing => $just => ",
  maybeIn: "$maybe => ",
}

type PrimitiveLiteral = string | number | boolean
type Discriminant = { field: string, leftValues: PrimitiveLiteral[] }
type InternalType =
  | { tag: JSPrimitive | "Unit" | "Uint8Array" | "Foreign" | "Opaque" }
  | { tag: "maybe", value: InternalType, absent: "null" | "undefined" }
  | { tag: "promise", value: InternalType }
  | { tag: "array", item: InternalType }
  | { tag: "union", members: [InternalType, InternalType], discriminant?: Discriminant }
  | { tag: "record", fields: [name: string, field: InternalType][] }

function wireType(type: InternalType): Type {
  switch (type.tag) {
    case "maybe": return { tag: "maybe", value: wireType(type.value) }
    case "promise": return { tag: "promise", value: wireType(type.value) }
    case "array": return { tag: "array", item: wireType(type.item) }
    case "union": return { tag: "union", members: [wireType(type.members[0]), wireType(type.members[1])] }
    case "record": return { tag: "record", fields: type.fields.map(([name, field]) => [name, wireType(field)]) }
    default: return type
  }
}

const object = (fields: [name: string, value: string][]) =>
  // A computed key also makes "__proto__" an ordinary field.
  `{ ${fields.map(([name, value]) => `[${JSON.stringify(name)}]: ${value}`).join(", ")} }`

const propertyAccess = (path: string[]) => path.map(prop => `[${JSON.stringify(prop)}]`).join("")

// Each call or read is a constant without an annotation, so no expected type can
// influence inference and later calls see exactly what TypeScript inferred.
function typedCall(item: Call, i: number): string {
  if (item.kind === "read") {
    return `import { ${item.member} as $target${i} } from ${JSON.stringify(item.target.specifier)}; const _${item.binding} = $target${i}${propertyAccess(item.path)}\n`
  }
  const { binding, member, target, args } = item
  const call = `(${args.map(typedArg).join(", ")})\n`
  return target.tag === "result" ? `const _${binding} = _${target.call}.${member}${call}`
    : `import { ${member} as $target${i} } from ${JSON.stringify(target.specifier)}; const _${binding} = $target${i}${call}`
}

function typedArg(arg: Arg): string {
  switch (arg.tag) {
    case "value": return `(null! as ${primitives[arg.type]})`
    case "literal": return JSON.stringify(arg.value)
    case "record": return object(arg.fields.map(([name, field]) => [name, typedArg(field)]))
    case "items": return `[${arg.items.map(typedArg).join(", ")}]`
    // The item meets its declaration like a literal, but no tuple accepts this.
    case "array": return `isFinite(0) ? [] : [${typedArg(arg.item)}, ...(null! as never[])]`
    case "nullable": return `isFinite(0) ? null : ${typedArg(arg.value)}`
    case "maybe": return `isFinite(0) ? undefined : ${typedArg(arg.value)}`
    case "either": return `isFinite(0) ? ${typedArg(arg.left)} : ${typedArg(arg.right)}`
    case "promise": return arg.value ? `Promise.resolve(${typedArg(arg.value)})` : "(null! as Promise<void>)"
    case "uint8array": return "(null! as Uint8Array)"
    case "foreign": return "(null! as unknown)"
    case "result": case "effect": return `_${arg.call}`
    case "callback": {
      const checks = arg.inputs.map((type, i) => type ? `x${i} satisfies ${primitives[type]}; ` : "")
      return `(${arg.inputs.map((_, i) => `x${i}`).join(", ")}) => { ${checks.join("")}${typedOutput(arg.output)} }`
    }
  }
}

function typedOutput(output: Output): string {
  switch (output.tag) {
    case "value": return `return null! as ${primitives[output.type]}`
    case "input": return `return x${output.index}`
    case "unit": return ""
  }
}

function adapter(item: Call, i: number, results: ReadonlyMap<string, InternalType>): { js: string, helpers: Helper[] } {
  const needed = new Set<Helper>()
  if (item.kind === "read") {
    const value = fromJS(results.get(item.binding)!, `$target${i}${propertyAccess(item.path)}`, needed)
    const helpers = helperOrder.filter(h => needed.has(h))
    const prefix = helpers.map(h => helperParams[h]).join("")
    const exportName = helpers.length ? `$raw_${item.binding}` : item.binding
    return {
      helpers,
      js: `import { ${item.member} as $target${i} } from ${JSON.stringify(item.target.specifier)}\n\
const $adapter${i} = ${prefix}() => ${value}
export { $adapter${i} as ${exportName} }
`,
    }
  }
  const { binding, member, target, args } = item
  const method = target.tag === "result"
  const values = args.map((arg, j) => runtimeArg(arg, `a${j}`, results, needed)).join(", ")
  const call = fromJS(results.get(binding)!, `${method ? `self.${member}` : `$target${i}`}(${values})`, needed)
  const helpers = helperOrder.filter(h => needed.has(h))
  const prefix = helpers.map(h => helperParams[h]).join("")
  const exportName = helpers.length ? `$raw_${binding}` : binding
  return {
    helpers,
    js: `${method ? "" : `import { ${member} as $target${i} } from ${JSON.stringify(target.specifier)}\n`}\
const $adapter${i} = ${prefix}${method ? "self => " : ""}${args.map((_, j) => `a${j} => `).join("")}() => ${call}
export { $adapter${i} as ${exportName} }
`,
  }
}

// JavaScript evaluates these in source order, once per run of the effect.
function runtimeArg(arg: Arg, path: string, results: ReadonlyMap<string, InternalType>, helpers: Set<Helper>): string {
  switch (arg.tag) {
    case "value": case "literal": case "uint8array": case "foreign": return path
    case "record": return object(arg.fields.map(([name, field]) => [name, runtimeArg(field, `${path}[${JSON.stringify(name)}]`, results, helpers)]))
    case "items": return `[${arg.items.map((item, i) => runtimeArg(item, `${path}[${i}]`, results, helpers)).join(", ")}]`
    case "array": return copyItems(path, runtimeArg(arg.item, "v", results, helpers))
    case "nullable": return copyNullable(path, runtimeArg(arg.value, "v", results, helpers))
    case "maybe": {
      helpers.add("maybeIn")
      const inner = runtimeArg(arg.value, "v", results, helpers)
      return `$maybe(undefined)(v => (${inner}))(${path})`
    }
    case "either": {
      helpers.add("eitherIn")
      const left = runtimeArg(arg.left, "v", results, helpers)
      const right = runtimeArg(arg.right, "v", results, helpers)
      return `$either(v => (${left}))(v => (${right}))(${path})`
    }
    case "promise": return arg.value ? copySettled(path, runtimeArg(arg.value, "v", results, helpers)) : path
    case "result": return toJS(results.get(arg.call)!, path, helpers)
    case "effect": return toJS(results.get(arg.call)!, `${path}()`, helpers)
    case "callback": {
      const inputs = arg.inputs.map((_, i) => `x${i}`)
      return `(${inputs.join(", ")}) => ${path}${inputs.map(x => `(${x})`).join("") || "()"}${arg.effect ? "()" : ""}`
    }
  }
}

const copyItems = (array: string, item: string) => `Array.from(${array}${item === "v" ? "" : `, v => (${item})`})`
const copyNullable = (value: string, inner: string) => inner === "v" ? value : `(v => v == null ? v : ${inner})(${value})`
const copySettled = (promise: string, value: string) => value === "v" ? promise : `${promise}.then(v => (${value}))`

function branchTest(type: Extract<InternalType, { tag: "union" }>): string {
  if (type.discriminant) {
    const access = `v[${JSON.stringify(type.discriminant.field)}]`
    return type.discriminant.leftValues.map(lit => `${access} === ${JSON.stringify(lit)}`).join(" || ")
  }
  switch (type.members[0].tag) {
    case "String": return 'typeof v === "string"'
    case "Number": return 'typeof v === "number"'
    case "Boolean": return 'typeof v === "boolean"'
    case "Uint8Array": return 'ArrayBuffer.isView(v) && Object.prototype.toString.call(v) === "[object Uint8Array]"'
    case "array": return "Array.isArray(v)"
    // In `alternatives`, only "promise" follows "record".
    case "record": return 'typeof v?.then !== "function"'
    default: return "false"
  }
}

// Convert a JavaScript value to PureScript: copy arrays and closed records so
// PureScript data stays immutable, wrap nullish values in Maybe, and tag unions
// with Either constructors supplied by the PureScript module.
function fromJS(type: InternalType, value: string, helpers: Set<Helper>): string {
  switch (type.tag) {
    case "record": return `(v => (${object(type.fields.map(([name, field]) => [name, fromJS(field, `v[${JSON.stringify(name)}]`, helpers)]))}))(${value})`
    case "array": return copyItems(value, fromJS(type.item, "v", helpers))
    case "maybe": {
      helpers.add("maybeOut")
      const inner = fromJS(type.value, "v", helpers)
      return `(v => v == null ? $nothing : $just(${inner}))(${value})`
    }
    case "promise": return copySettled(value, fromJS(type.value, "v", helpers))
    case "union": {
      helpers.add("eitherOut")
      const [first, second] = type.members
      const left = fromJS(first, "v", helpers)
      const right = fromJS(second, "v", helpers)
      return `(v => (${branchTest(type)}) ? $left(${left}) : $right(${right}))(${value})`
    }
    // A void function may still return a value.
    case "Unit": return `void ${value}`
    default: return value
  }
}

// Convert a PureScript value returned by an earlier call back to JavaScript:
// copy arrays and closed records and unwrap Maybe/Either back to JS values.
function toJS(type: InternalType, value: string, helpers: Set<Helper>): string {
  switch (type.tag) {
    case "record": return `(v => (${object(type.fields.map(([name, field]) => [name, toJS(field, `v[${JSON.stringify(name)}]`, helpers)]))}))(${value})`
    case "array": return copyItems(value, toJS(type.item, "v", helpers))
    case "maybe": {
      helpers.add("maybeIn")
      const absent = type.absent === "null" ? "null" : "undefined"
      const inner = toJS(type.value, "v", helpers)
      return `$maybe(${absent})(v => (${inner}))(${value})`
    }
    case "promise": return copySettled(value, toJS(type.value, "v", helpers))
    case "union": {
      helpers.add("eitherIn")
      const [first, second] = type.members
      const left = toJS(first, "v", helpers)
      const right = toJS(second, "v", helpers)
      return `$either(v => (${left}))(v => (${right}))(${value})`
    }
    default: return value
  }
}

export async function check(project: NpmProject, directory: string, calls: Call[], sourceDirectory?: string): Promise<Failed | { response: Checked, inputs: Inputs }> {
  const specifiers = new Set(calls.flatMap(({ target }) => target.tag === "package" ? [target.specifier] : []))
  const resolving = resolveAtRuntime(directory, [...specifiers])
  const sources = calls.map(typedCall)
  const builtins = [...specifiers].some(specifier => specifier.startsWith("node:"))
  const { program, source, reads } = project.open(directory, sources.join(""), builtins, sourceDirectory)
  let end = 0
  const ends = sources.map(text => end += text.length)
  const firstBuiltin = Math.max(0, calls.findIndex(({ target }) => target.tag === "package" && target.specifier.startsWith("node:")))
  const errors: Failed["errors"] = ts.getPreEmitDiagnostics(program, source).map(diagnostic =>
    ({ call: diagnostic.start === undefined ? firstBuiltin : ends.findIndex(end => diagnostic.start! < end), message: messageOf(diagnostic) }))
  if (errors.length) return { tag: "failed", errors }

  const checker = program.getTypeChecker()
  const resolutions = await resolving
  const packages = resolutions.flatMap(r => r.tag === "resolved" ? [r] : [])
  const imports = source.statements.filter(ts.isImportDeclaration)
  for (const resolution of resolutions) {
    const { moduleSpecifier } = imports.find(i => (i.moduleSpecifier as ts.StringLiteral).text === resolution.specifier)!
    const types = checker.getSymbolAtLocation(moduleSpecifier)!.declarations![0]!.getSourceFile().fileName
    const problem = packageProblem(resolution, types)
    if (problem) errors.push({
      call: calls.findIndex(({ target }) => target.tag === "package" && target.specifier === resolution.specifier),
      message: `Cannot import '${resolution.specifier}': ${problem}`,
    })
  }

  const results = new Map<string, InternalType>()
  const partial: { result: Type, callbacks: (JSPrimitive[] | null)[] }[] = []
  source.statements.filter(ts.isVariableStatement).forEach((statement, i) => {
    const item = calls[i]!
    const expression = statement.declarationList.declarations[0]!.initializer!
    const fail = (message: string) => { errors.push({ call: i, message }) }
    let callbacks: (JSPrimitive[] | null)[] = []
    if (item.kind === "read") {
      let receiver = expression
      while (ts.isElementAccessExpression(receiver)) {
        receiver = receiver.expression
        if (isAny(checker.getTypeAtLocation(receiver))) {
          return fail(`Cannot verify property read '${[item.member, ...item.path].join(".")}': receiver is declared as any`)
        }
      }
    } else {
      const invocation = expression as ts.CallExpression
      if (isAny(checker.getTypeAtLocation(invocation.expression))) return fail(`Cannot verify this call: ${item.member} is declared as any`)
      invocation.arguments.forEach((argument, j) => {
        if (!isVerified(argument, checker)) fail(`Cannot verify argument ${j + 1}: a type is any where the other is not. Only a Foreign can meet any`)
      })
      callbacks = invocation.arguments.map((argument, j) => {
        if (!ts.isArrowFunction(argument)) return null
        const inputs = callbackInputs(argument, checker)
        if (typeof inputs === "string") fail(`Unsupported callback in argument ${j + 1}: ${inputs}`)
        return typeof inputs === "string" ? null : inputs
      })
    }
    const type = checker.getTypeAtLocation(expression)
    const result = describe(type, checker) ?? (isHandle(type, checker) ? { tag: "Opaque" as const } : undefined)
    if (!result) return fail(`Unsupported result type '${checker.typeToString(type)}'. Expected a primitive, Uint8Array, optional/nullable, array or closed record of data, promise, any, a runtime-distinguishable union of two of these, or a library object`)
    results.set(item.binding, result)
    partial.push({ result: wireType(result), callbacks })
  })
  if (errors.length) return { tag: "failed", errors }
  const emitted = calls.map((call, i) => adapter(call, i, results))
  return {
    response: {
      tag: "checked",
      js: emitted.map(e => e.js).join(""),
      calls: partial.map((entry, i) => ({ ...entry, helpers: emitted[i]!.helpers })),
    },
    inputs: { reads, packages },
  }
}

const isAny = (type: ts.Type) => !!(type.flags & ts.TypeFlags.Any)
const isForeign = (type: ts.Type) => !!(type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))

// Strict TypeScript still lets anything meet any, declared or inferred. Literals
// are compared by their parts, where TypeScript knows what each one meets.
function isVerified(argument: ts.Expression, checker: ts.TypeChecker): boolean {
  if (ts.isConditionalExpression(argument)) {
    const synthetic = ts.isArrayLiteralExpression(argument.whenTrue) && !argument.whenTrue.elements.length ||
      argument.whenTrue.kind === ts.SyntaxKind.NullKeyword ||
      ts.isIdentifier(argument.whenTrue) && argument.whenTrue.text === "undefined"
    return (synthetic || isVerified(argument.whenTrue, checker)) && isVerified(argument.whenFalse, checker)
  }
  const expected = checker.getContextualType(argument)
  if (!expected || !isAny(expected)) {
    if (ts.isObjectLiteralExpression(argument)) {
      return argument.properties.every(property => isVerified((property as ts.PropertyAssignment).initializer, checker))
    }
    if (ts.isArrayLiteralExpression(argument)) return argument.elements.every(item => ts.isSpreadElement(item) || isVerified(item, checker))
  }
  return !expected || agrees(checker.getTypeAtLocation(argument), expected, checker)
}

// Whether any only meets any or unknown, in all data that the first type has.
function agrees(actual: ts.Type, expected: ts.Type, checker: ts.TypeChecker): boolean {
  if (isForeign(actual) || isAny(expected)) return isForeign(actual) && isForeign(expected)
  if (actual.isUnion()) return actual.types.every(part => agrees(part, expected, checker))
  if (isForeign(expected) || !isObject(actual)) return true
  const described = describe(actual, checker)
  if (!described || described.tag === "Uint8Array") return true
  const candidates = expected.isUnion() ? expected.types.filter(type => checker.isTypeAssignableTo(actual, type)) : [expected]
  const both = (part: (type: ts.Type) => ts.Type | undefined) => (candidate: ts.Type) => {
    const [a, b] = [part(actual), part(candidate)]
    return !a || !b || agrees(a, b, checker)
  }
  const parts = checker.isArrayType(actual) ? [both(type => checker.getIndexTypeOfType(type, ts.IndexKind.Number))]
    : isPromise(actual) ? [both(type => checker.getAwaitedType(type))]
    : actual.getProperties().map(({ name }) => both(type => {
      const property = type.getProperty(name)
      return property ? checker.getTypeOfSymbol(property) : checker.getIndexTypeOfType(type, ts.IndexKind.String)
    }))
  return !candidates.length || candidates.some(candidate => parts.every(part => part(candidate)))
}

// What the library passes to each input of a callback, or a problem.
function callbackInputs(callback: ts.ArrowFunction, checker: ts.TypeChecker): JSPrimitive[] | string {
  const declared = checker.getContextualType(callback)?.getCallSignatures()[0]?.parameters ?? []
  const inputs: JSPrimitive[] = []
  for (const [i, parameter] of callback.parameters.entries()) {
    const declaration = declared[i]?.valueDeclaration
    if (!declaration || ts.isParameter(declaration) && declaration.dotDotDotToken) return `the library may not pass input ${i + 1}`
    const type = checker.getTypeAtLocation(parameter)
    const input = primitive(type, checker)
    if (!input) return `input ${i + 1} has type '${checker.typeToString(type)}', expected string, number or boolean`
    inputs.push(input)
  }
  return inputs
}

function primitive(type: ts.Type, checker: ts.TypeChecker): JSPrimitive | undefined {
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Never)) return undefined
  if (checker.isTypeAssignableTo(type, checker.getStringType())) return "String"
  if (checker.isTypeAssignableTo(type, checker.getNumberType())) return "Number"
  if (checker.isTypeAssignableTo(type, checker.getBooleanType())) return "Boolean"
  return undefined
}

const isObject = (type: ts.Type) =>
  !!(type.flags & (ts.TypeFlags.Object | ts.TypeFlags.NonPrimitive | ts.TypeFlags.Intersection))
const isPromise = (type: ts.Type) => type.symbol?.name === "Promise"

const uint8Arrays = new WeakMap<ts.TypeChecker, ts.Type | undefined>()
function isUint8Array(type: ts.Type, checker: ts.TypeChecker): boolean {
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Never | ts.TypeFlags.Unknown)) return false
  let target = uint8Arrays.get(checker)
  if (!uint8Arrays.has(checker)) {
    const symbol = checker.resolveName("Uint8Array", undefined, ts.SymbolFlags.Value, false)
    const prototype = symbol && checker.getPropertyOfType(checker.getTypeOfSymbol(symbol), "prototype")
    target = prototype && checker.getTypeOfSymbol(prototype)
    uint8Arrays.set(checker, target)
  }
  return !!target && checker.isTypeAssignableTo(type, target)
}

// A copy would lose the behaviour or identity of these, so PureScript holds
// the original. A union of objects cannot be told apart, so it stays whole.
function isHandle(type: ts.Type, checker: ts.TypeChecker): boolean {
  if (type.isUnion()) return type.types.every(isObject)
  return isObject(type) && !isPromise(type) && hasBehaviour(type, checker)
}

function hasBehaviour(type: ts.Type, checker: ts.TypeChecker): boolean {
  return !!(type.flags & ts.TypeFlags.NonPrimitive) || type.getCallSignatures().length + type.getConstructSignatures().length > 0 ||
    type.getProperties().some(property => /^__[@#]/.test(property.name) ||
      property.valueDeclaration && ts.isClassLike(property.valueDeclaration.parent) ||
      checker.getNonNullableType(checker.getTypeOfSymbol(property)).getCallSignatures().length)
}

function literalsOf(type: ts.Type, checker: ts.TypeChecker): PrimitiveLiteral[] | undefined {
  if (type.isStringLiteral()) return [type.value]
  if (type.isNumberLiteral()) return Number.isNaN(type.value) ? undefined : [type.value]
  if (type.flags & ts.TypeFlags.BooleanLiteral) {
    const text = checker.typeToString(type)
    if (text === "true") return [true]
    if (text === "false") return [false]
    return undefined
  }
  if (type.isUnion()) {
    const out: PrimitiveLiteral[] = []
    for (const part of type.types) {
      const lits = literalsOf(part, checker)
      if (!lits) return undefined
      for (const lit of lits) if (!out.includes(lit)) out.push(lit)
    }
    return out.length ? out : undefined
  }
  return undefined
}

const compareJson = (x: PrimitiveLiteral, y: PrimitiveLiteral) => {
  const a = JSON.stringify(x), b = JSON.stringify(y)
  return a < b ? -1 : a > b ? 1 : 0
}

function findDiscriminant(
  sourcesA: ts.Type[],
  sourcesB: ts.Type[],
  checker: ts.TypeChecker,
): { field: string, leftValues: PrimitiveLiteral[], swap: boolean } | undefined {
  const common = sourcesA[0]!.getProperties()
    .map(p => p.name)
    .filter(name =>
      [...sourcesA, ...sourcesB].every(t => {
        const prop = t.getProperty(name)
        return prop && !(prop.flags & ts.SymbolFlags.Optional)
      }))
    .sort()
  for (const field of common) {
    const collect = (sources: ts.Type[]): PrimitiveLiteral[] | undefined => {
      const all: PrimitiveLiteral[] = []
      for (const src of sources) {
        const lits = literalsOf(checker.getTypeOfSymbol(src.getProperty(field)!), checker)
        if (!lits) return undefined
        for (const lit of lits) if (!all.includes(lit)) all.push(lit)
      }
      return all.length ? all : undefined
    }
    const litsA = collect(sourcesA)
    const litsB = collect(sourcesB)
    if (!litsA || !litsB || litsA.some(x => litsB.includes(x))) continue
    const sortedA = [...litsA].sort(compareJson)
    const sortedB = [...litsB].sort(compareJson)
    const swap = compareJson(sortedB[0]!, sortedA[0]!) < 0
    return { field, leftValues: swap ? sortedB : sortedA, swap }
  }
  return undefined
}

// Members of a union in this order, so its PureScript type is stable.
const alternatives: InternalType["tag"][] = ["String", "Number", "Boolean", "Uint8Array", "array", "record", "promise"]

// Data in terms PureScript can represent. A JS number never becomes an Int.
function describe(type: ts.Type, checker: ts.TypeChecker, seen: ts.Type[] = []): InternalType | undefined {
  const inner = (part: ts.Type) => describe(part, checker, [...seen, type])
  const combine = (parts: ts.Type[]): InternalType | undefined => {
    const entries: { member: InternalType, sources: ts.Type[] }[] = []
    for (const part of parts) {
      const member = inner(part)
      if (!member || !alternatives.includes(member.tag)) return undefined
      const key = JSON.stringify(member)
      const existing = entries.find(e => JSON.stringify(e.member) === key)
      if (existing) existing.sources.push(part)
      else entries.push({ member, sources: [part] })
    }
    if (!entries.length) return undefined
    if (entries.length === 1) return entries[0]!.member
    if (entries.length > 2) return undefined
    const [a, b] = entries as [typeof entries[number], typeof entries[number]]
    if (a.member.tag === "record" && b.member.tag === "record") {
      const disc = findDiscriminant(a.sources, b.sources, checker)
      if (!disc) return undefined
      return disc.swap
        ? { tag: "union", members: [b.member, a.member], discriminant: { field: disc.field, leftValues: disc.leftValues } }
        : { tag: "union", members: [a.member, b.member], discriminant: { field: disc.field, leftValues: disc.leftValues } }
    }
    if (a.member.tag === b.member.tag) return undefined
    const ordered = [a.member, b.member].sort((x, y) => alternatives.indexOf(x.tag) - alternatives.indexOf(y.tag)) as [InternalType, InternalType]
    return { tag: "union", members: ordered }
  }
  if (seen.includes(type)) return undefined
  if (isForeign(type)) return { tag: "Foreign" }
  // Such as void | undefined.
  const nothing = ts.TypeFlags.Void | ts.TypeFlags.Undefined
  if (type.flags & nothing || type.isUnion() && type.types.every(part => part.flags & nothing)) return { tag: "Unit" }
  const plain = primitive(type, checker)
  if (plain) return { tag: plain }
  if (type.isUnion()) {
    const nullish = ts.TypeFlags.Null | ts.TypeFlags.Undefined
    const present = type.types.filter(part => !(part.flags & nullish))
    if (present.length < type.types.length) {
      if (!present.length) return undefined
      const value = present.length === 1 ? inner(present[0]!) : combine(present)
      if (!value || value.tag === "Unit" || value.tag === "Foreign" || value.tag === "maybe") return undefined
      const hasUndefined = type.types.some(part => !!(part.flags & ts.TypeFlags.Undefined))
      return { tag: "maybe", value, absent: hasUndefined ? "undefined" : "null" }
    }
    return combine(type.types)
  }
  if (!isObject(type)) return undefined
  if (checker.isArrayType(type)) {
    const item = inner(checker.getIndexTypeOfType(type, ts.IndexKind.Number)!)
    return item && { tag: "array", item }
  }
  if (isUint8Array(type, checker)) return { tag: "Uint8Array" }
  const awaited = isPromise(type) && checker.getAwaitedType(type)
  if (awaited) {
    const value = inner(awaited)
    return value && { tag: "promise", value }
  }
  const properties = type.getProperties()
  if (!properties.length || hasBehaviour(type, checker) || checker.getIndexInfosOfType(type).length) return undefined
  const fields: [string, InternalType][] = []
  for (const property of properties) {
    const raw = inner(checker.getTypeOfSymbol(property))
    if (!raw) return undefined
    const optional = !!(property.flags & ts.SymbolFlags.Optional)
    const field = optional && raw.tag !== "maybe" && raw.tag !== "Foreign" && raw.tag !== "Unit"
      ? { tag: "maybe" as const, value: raw, absent: "undefined" as const } : raw
    fields.push([property.name, field])
  }
  return { tag: "record", fields }
}
