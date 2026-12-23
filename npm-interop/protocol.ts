// The compiler writes one JSON request per line and reads one response per
// line. Make/Npm.hs and Ide/Npm.hs are the other side.
export type Request =
  | { tag: "check", directory: string, sourceDirectory?: string, calls: Call[] }
  | { tag: "symbols", directory: string, sourceDirectory?: string, specifier: string, prefix: string }

export type Helper = "eitherOut" | "eitherIn" | "maybeOut" | "maybeIn"

export type Response = Checked | Failed | { tag: "symbols", symbols: NpmSymbol[] }
export interface Checked { tag: "checked", js: string, calls: { result: Type, callbacks: (JSPrimitive[] | null)[], helpers: Helper[] }[] }
export interface Failed { tag: "failed", errors: { call: number, message: string }[] }

// The adapter exports each call or read as its binding. Later calls refer to it.
export type Call = { binding: string } & CallSpec
export type CallSpec =
  | { kind?: "call", member: string, target: Target, args: Arg[] }
  | { kind: "read", member: string, path: string[], target: { tag: "package", specifier: string } }
export type Target = { tag: "package", specifier: string } | { tag: "result", call: string }

export type Primitive = "Int" | JSPrimitive
export type JSPrimitive = "Number" | "String" | "Boolean"

export type Arg =
  | { tag: "value", type: Primitive }
  | { tag: "literal", value: boolean | number | string }
  | { tag: "record", fields: [name: string, field: Arg][] }
  | { tag: "items", items: Arg[] }
  // An array of unknown length, optional/nullable/either values, and a promise of something or of nothing.
  | { tag: "array", item: Arg }
  | { tag: "nullable", value: Arg }
  | { tag: "maybe", value: Arg }
  | { tag: "either", left: Arg, right: Arg }
  | { tag: "promise", value: Arg | null }
  | { tag: "uint8array" }
  | { tag: "foreign" }
  // The value of an earlier call, or its effect to run with this one.
  | { tag: "result" | "effect", call: string }
  // A curried PureScript function. The library's type supplies null inputs.
  | { tag: "callback", inputs: (Primitive | null)[], output: Output, effect: boolean }
export type Output = { tag: "value", type: Primitive } | { tag: "unit" } | { tag: "input", index: number }

export type Type =
  | { tag: JSPrimitive | "Unit" | "Uint8Array" | "Foreign" | "Opaque" }
  | { tag: "maybe", value: Type }
  | { tag: "promise", value: Type }
  | { tag: "array", item: Type }
  | { tag: "union", members: [Type, Type] }
  | { tag: "record", fields: [name: string, field: Type][] }

type Position = [line: number, column: number]
export interface NpmSymbol {
  name: string
  type: string
  documentation: string
  definedAt: { name: string, start: Position, end: Position }
}
