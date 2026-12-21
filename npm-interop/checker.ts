import ts from "typescript"
import type { Inputs } from "./cache.ts"
import { messageOf, type NpmProject, packageProblem, resolveAtRuntime } from "./project.ts"
import type { Arg, Call, Checked, Failed, JSPrimitive, Output, Type } from "./protocol.ts"

const primitives = { Int: "number", Number: "number", String: "string", Boolean: "boolean" } as const
const object = (fields: [name: string, value: string][]) =>
  // A computed key also makes "__proto__" an ordinary field.
  `{ ${fields.map(([name, value]) => `[${JSON.stringify(name)}]: ${value}`).join(", ")} }`

// Each call is a constant without an annotation, so no expected type can
// influence inference and later calls see exactly what TypeScript inferred.
function typedCall({ binding, member, target, args }: Call, i: number): string {
  const call = `(${args.map(typedArg).join(", ")})\n`
  return target.tag === "result" ? `const _${binding} = _${target.call}.${member}${call}`
    : `import { ${member} as $target${i} } from ${JSON.stringify(target.specifier)}; const _${binding} = $target${i}${call}`
}

function typedArg(arg: Arg): string {
  switch (arg.tag) {
    case "value": return `(null! as ${primitives[arg.type]})`
    case "literal": return JSON.stringify(arg.value)
    case "record": return object(arg.fields.map(([name, field]) => [name, typedArg(field)]))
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

function adapter({ binding, member, target, args }: Call, i: number, results: ReadonlyMap<string, Type>): string {
  const method = target.tag === "result"
  const values = args.map((arg, j) => runtimeArg(arg, `a${j}`, results)).join(", ")
  const call = copy(results.get(binding)!, `${method ? `self.${member}` : `$target${i}`}(${values})`)
  return `${method ? "" : `import { ${member} as $target${i} } from ${JSON.stringify(target.specifier)}\n`}\
const $adapter${i} = ${method ? "self => " : ""}${args.map((_, j) => `a${j} => `).join("")}() => ${call}
export { $adapter${i} as ${binding} }
`
}

// JavaScript evaluates these in source order, once per run of the effect.
function runtimeArg(arg: Arg, path: string, results: ReadonlyMap<string, Type>): string {
  switch (arg.tag) {
    case "value": case "literal": return path
    case "record": return object(arg.fields.map(([name, field]) => [name, runtimeArg(field, `${path}[${JSON.stringify(name)}]`, results)]))
    case "result": return copy(results.get(arg.call)!, path)
    case "effect": return `${path}()`
    case "callback": {
      const inputs = arg.inputs.map((_, i) => `x${i}`)
      return `(${inputs.join(", ")}) => ${path}${inputs.map(x => `(${x})`).join("") || "()"}${arg.effect ? "()" : ""}`
    }
  }
}

// PureScript data is immutable. A record crosses the boundary as a new object
// with its known fields, while an opaque value keeps its identity.
function copy(type: Type, value: string): string {
  switch (type.tag) {
    case "record": return `(v => (${object(type.fields.map(([name, field]) => [name, copy(field, `v[${JSON.stringify(name)}]`)]))}))(${value})`
    case "promise": {
      const settled = copy(type.value, "v")
      return settled === "v" ? value : `${value}.then(v => ${settled})`
    }
    case "union": {
      const member = (tag: Type["tag"]) => copy(type.members.find(member => member.tag === tag) ?? { tag: "Opaque" }, "v")
      const [record, promise] = [member("record"), member("promise")]
      return record === "v" && promise === "v" ? value
        : `(v => typeof v?.then === "function" ? ${promise} : typeof v === "object" ? ${record} : v)(${value})`
    }
    // A void function may still return a value.
    case "Unit": return `void ${value}`
    default: return value
  }
}

export async function check(project: NpmProject, directory: string, calls: Call[]): Promise<Failed | { response: Checked, inputs: Inputs }> {
  const specifiers = new Set(calls.flatMap(({ target }) => target.tag === "package" ? [target.specifier] : []))
  const resolving = resolveAtRuntime(directory, [...specifiers])
  const sources = calls.map(typedCall)
  const { program, source, reads } = project.open(directory, sources.join(""))
  let end = 0
  const ends = sources.map(text => end += text.length)
  const errors: Failed["errors"] = ts.getPreEmitDiagnostics(program, source).map(diagnostic =>
    ({ call: ends.findIndex(end => (diagnostic.start ?? 0) < end), message: messageOf(diagnostic) }))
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

  const results = new Map<string, Type>()
  const checked: Checked["calls"] = []
  source.statements.filter(ts.isVariableStatement).forEach((statement, i) => {
    const expression = statement.declarationList.declarations[0]!.initializer as ts.CallExpression
    const fail = (message: string) => { errors.push({ call: i, message }) }
    expression.arguments.forEach((argument, j) => {
      if (acceptsAny(argument, checker)) fail(`Cannot verify argument ${j + 1}: the declaration accepts any`)
    })
    const callbacks = expression.arguments.map((argument, j) => {
      if (!ts.isArrowFunction(argument)) return null
      const inputs = callbackInputs(argument, checker)
      if (typeof inputs === "string") fail(`Unsupported callback in argument ${j + 1}: ${inputs}`)
      return typeof inputs === "string" ? null : inputs
    })
    const type = checker.getTypeAtLocation(expression)
    const result = describe(type, checker) ?? (isHandle(type, checker) ? { tag: "Opaque" as const } : undefined)
    if (!result) return fail(`Unsupported result type '${checker.typeToString(type)}'. Expected a primitive, a closed record of data, a promise, a union of two of these, or a library object`)
    results.set(calls[i]!.binding, result)
    checked.push({ result, callbacks })
  })
  if (errors.length) return { tag: "failed", errors }
  return {
    response: { tag: "checked", js: calls.map((call, i) => adapter(call, i, results)).join(""), calls: checked },
    inputs: { reads, packages },
  }
}

// Strict TypeScript still lets anything meet a declared any.
function acceptsAny(argument: ts.Expression, checker: ts.TypeChecker): boolean {
  const expected = checker.getContextualType(argument)
  return !!expected && !!(expected.flags & ts.TypeFlags.Any) || ts.isObjectLiteralExpression(argument) &&
    argument.properties.some(property => acceptsAny((property as ts.PropertyAssignment).initializer, checker))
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

// A copy would lose the behaviour or identity of these, so PureScript holds
// the original. A union of objects cannot be told apart, so it stays whole.
function isHandle(type: ts.Type, checker: ts.TypeChecker): boolean {
  if (type.isUnion()) return type.types.every(isObject)
  return isObject(type) && type.symbol?.name !== "Promise" && hasBehaviour(type, checker)
}

function hasBehaviour(type: ts.Type, checker: ts.TypeChecker): boolean {
  return !!(type.flags & ts.TypeFlags.NonPrimitive) || type.getCallSignatures().length + type.getConstructSignatures().length > 0 ||
    type.getProperties().some(property => /^__[@#]/.test(property.name) ||
      property.valueDeclaration && ts.isClassLike(property.valueDeclaration.parent) ||
      checker.getNonNullableType(checker.getTypeOfSymbol(property)).getCallSignatures().length)
}

// Members of a union in this order, so its PureScript type is stable.
const alternatives: Type["tag"][] = ["String", "Number", "Boolean", "record", "promise"]

// Data in terms PureScript can represent. A JS number never becomes an Int.
function describe(type: ts.Type, checker: ts.TypeChecker, seen: ts.Type[] = []): Type | undefined {
  const inner = (part: ts.Type) => describe(part, checker, [...seen, type])
  if (seen.includes(type)) return undefined
  if (type.flags & ts.TypeFlags.Void) return { tag: "Unit" }
  const plain = primitive(type, checker)
  if (plain) return { tag: plain }
  if (type.isUnion()) {
    const members: Type[] = []
    for (const part of type.types) {
      const member = inner(part)
      if (!member || !alternatives.includes(member.tag)) return undefined
      if (!members.some(known => JSON.stringify(known) === JSON.stringify(member))) members.push(member)
    }
    members.sort((a, b) => alternatives.indexOf(a.tag) - alternatives.indexOf(b.tag))
    const [first, second, third] = members
    if (!first || !second) return first
    return third || first.tag === second.tag ? undefined : { tag: "union", members: [first, second] }
  }
  if (!isObject(type)) return undefined
  const awaited = type.symbol?.name === "Promise" && checker.getAwaitedType(type)
  if (awaited) {
    const value = inner(awaited)
    return value && { tag: "promise", value }
  }
  const properties = type.getProperties()
  if (!properties.length || hasBehaviour(type, checker) || checker.getIndexInfosOfType(type).length) return undefined
  const fields: [string, Type][] = []
  for (const property of properties) {
    const field = property.flags & ts.SymbolFlags.Optional ? undefined : inner(checker.getTypeOfSymbol(property))
    if (!field) return undefined
    fields.push([property.name, field])
  }
  return { tag: "record", fields }
}
