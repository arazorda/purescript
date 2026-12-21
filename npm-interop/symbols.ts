// An on-demand index of the npm exports a PureScript module can call
// directly, for completion, documentation and go-to-definition.
//
// A lookup checks one virtual module beside the eventual output with a single
// namespace import of the package, using the same project, options and
// resolution checks as compilation, so the editor sees the package that the
// build would check and run. Names are filtered and sorted before any type is
// computed, and only the returned matches are described. Nothing is cached
// here: the project reuses unchanged declarations and resolutions and rereads
// edited ones, and every lookup resolves from its own directory.
import fs from "node:fs"
import { resolve } from "node:path"
import ts from "typescript"
import { options, validateSpecifier } from "./checker.ts"
import type { NpmProject } from "./project.ts"

export interface SymbolQuery {
  specifier: string
  /** Case-sensitive prefix of the export name. */
  prefix?: string
  /** Exact export name. */
  identifier?: string
  /** Most symbols returned, 100 by default and at most 500. */
  limit?: number
}

/** A source span as PureScript sends it: 1-based [line, column] pairs. */
export interface DefinedAt {
  name: string
  start: [number, number]
  end: [number, number]
}

export interface NpmSymbol {
  name: string
  type: string
  documentation?: string
  definedAt?: DefinedAt
}

export type SymbolResponse = { symbols: NpmSymbol[] } | { error: string }

export const defaultLimit = 100
export const maximumLimit = 500

// Words PureScript reserves, which cannot follow an alias as `Alias.name`.
const pursReserved = new Set(`
  ado case class data derive do else false forall foreign if import in infix
  infixl infixr instance let module newtype of then true type where
`.trim().split(/\s+/))

// A name both PureScript (`Alias.name`) and an ES named import accept.
const callableName = (name: string): boolean =>
  /^[a-z_][A-Za-z0-9_]*$/.test(name) && name !== "_" && name !== "default" && !pursReserved.has(name)

const typeFlags = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.WriteArrowStyleSignature

const resolveAlias = (symbol: ts.Symbol, checker: ts.TypeChecker): ts.Symbol =>
  symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol

// Every call signature, so overloads stay visible.
function describeType(signatures: readonly ts.Signature[], checker: ts.TypeChecker): string {
  const printed = signatures.map(signature =>
    checker.signatureToString(signature, undefined, typeFlags))
  if (printed.length === 1) return printed[0]!
  const members = signatures.map(signature =>
    checker.signatureToString(signature, undefined, ts.TypeFormatFlags.NoTruncation))
  return `{ ${members.join("; ")} }`
}

function describeTags(tags: readonly ts.JSDocTagInfo[]): string[] {
  return tags.map(tag => {
    const text = ts.displayPartsToString(tag.text).trim()
    return text ? `@${tag.name} ${text}` : `@${tag.name}`
  })
}

// The JSDoc of the export, or else of its first documented overload, with
// its tags.
function describeDocumentation(symbol: ts.Symbol, signatures: readonly ts.Signature[], checker: ts.TypeChecker): string | undefined {
  let comment = ts.displayPartsToString(symbol.getDocumentationComment(checker)).trim()
  let tags = symbol.getJsDocTags(checker)
  if (!comment && !tags.length) {
    const documented = signatures.find(signature =>
      signature.getDocumentationComment(checker).length || signature.getJsDocTags().length)
    if (documented) {
      comment = ts.displayPartsToString(documented.getDocumentationComment(checker)).trim()
      tags = documented.getJsDocTags()
    }
  }
  const text = [comment, ...describeTags(tags)].filter(Boolean).join("\n")
  return text || undefined
}

const realpath = (file: string): string => {
  try {
    return fs.realpathSync.native(file)
  } catch {
    return file
  }
}

function describeLocation(symbol: ts.Symbol): DefinedAt | undefined {
  const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0]
  if (!declaration) return undefined
  const file = declaration.getSourceFile()
  const position = (offset: number): [number, number] => {
    const { line, character } = file.getLineAndCharacterOfPosition(offset)
    return [line + 1, character + 1]
  }
  return {
    name: realpath(file.fileName),
    start: position(declaration.getStart(file)),
    end: position(declaration.getEnd()),
  }
}

/**
 * Find the exports of `query.specifier`, as resolved from `directory`, that
 * PureScript can call directly: named value exports with at least one call
 * signature, including re-exports. Symbols are sorted by name.
 */
export function lookupSymbols(project: NpmProject, directory: string, query: SymbolQuery): SymbolResponse {
  const { specifier, prefix = "", identifier } = query
  const problems = validateSpecifier(specifier)
  if (problems.length) return { error: problems.join("\n") }
  const limit = Math.min(maximumLimit, Math.max(0, Math.floor(query.limit ?? defaultLimit)))

  const file = resolve(directory, "__purs_npm.mts")
  const source = ts.createSourceFile(file, `import * as $npm from ${JSON.stringify(specifier)}\n`, ts.ScriptTarget.ES2022, true)
  const program = project.createProgram(file, source, options)
  const diagnostics = [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)]
    .filter(diagnostic => diagnostic.category === ts.DiagnosticCategory.Error)
  if (diagnostics.length) {
    return { error: diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("\n") }
  }
  const resolutionErrors = project.resolutionErrors(program, source)
  if (resolutionErrors.length) return { error: resolutionErrors.map(e => e.message).join("\n") }

  const checker = program.getTypeChecker()
  const declaration = source.statements[0] as ts.ImportDeclaration
  const module = checker.getSymbolAtLocation(declaration.moduleSpecifier)
  if (!module) return { error: `Cannot find the exports of '${specifier}'` }

  // Names first: filtering and sorting need no types. The namespace adds the
  // members TypeScript lets an ES module import from a CommonJS `export =`.
  const namespace = (declaration.importClause!.namedBindings as ts.NamespaceImport).name
  const values = checker.getTypeAtLocation(namespace)
  const names = values.getProperties()
    .map(symbol => symbol.getName())
    .filter(name => callableName(name) && name.startsWith(prefix) && (identifier === undefined || name === identifier))
    .sort()

  const symbols: NpmSymbol[] = []
  for (const name of names) {
    if (symbols.length >= limit) break
    // A type-only star re-export can appear in getProperties() even though
    // the value lookup used by a JavaScript property access rejects it.
    const exported = values.getProperty(name)
    if (!exported) continue
    const target = resolveAlias(exported, checker)
    if (!(target.flags & ts.SymbolFlags.Value)) continue
    const signatures = checker.getTypeOfSymbol(target).getCallSignatures()
    if (!signatures.length) continue
    const documentation = describeDocumentation(target, signatures, checker)
      ?? (exported !== target ? describeDocumentation(exported, [], checker) : undefined)
    const definedAt = describeLocation(target)
    symbols.push({
      name,
      type: describeType(signatures, checker),
      ...(documentation !== undefined ? { documentation } : {}),
      ...(definedAt ? { definedAt } : {}),
    })
  }
  return { symbols }
}
