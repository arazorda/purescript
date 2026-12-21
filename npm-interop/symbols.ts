import { resolve } from "node:path"
import ts from "typescript"
import { options, validateSpecifier } from "./checker.ts"
import { realpath, type NpmProject } from "./project.ts"

export type SymbolQuery = { specifier: string, limit?: number } & (
  | { prefix?: string, identifier?: never }
  | { identifier: string, prefix?: never }
)
export const maximumLimit = 500

type Position = [number, number]
export interface NpmSymbol {
  name: string
  type: string
  documentation?: string
  definedAt?: { name: string, start: Position, end: Position }
}

const reserved = new Set(`
  _ default ado case class data derive do else false forall foreign if import in
  infix infixl infixr instance let module newtype of then true type where
`.trim().split(/\s+/))

function documentation(symbol: ts.Symbol, checker: ts.TypeChecker, signatures: readonly ts.Signature[] = []) {
  for (const item of [symbol, ...signatures]) {
    const comment = ts.displayPartsToString(item.getDocumentationComment(checker)).trim()
    const tags = item.getJsDocTags(checker).map(tag =>
      `@${tag.name} ${ts.displayPartsToString(tag.text)}`.trim())
    if (comment || tags.length) return [comment, ...tags].filter(Boolean).join("\n")
  }
  return undefined
}

/** Query a namespace from the same output directory and project as compilation. */
export function lookupSymbols(project: NpmProject, directory: string, query: SymbolQuery): { symbols: NpmSymbol[] } | { error: string } {
  const { specifier, prefix = "", identifier, limit = 100 } = query
  const problems = validateSpecifier(specifier)
  if (problems.length) return { error: problems.join("\n") }

  const file = resolve(directory, "__purs_npm.mts")
  const source = ts.createSourceFile(file, `import * as $npm from ${JSON.stringify(specifier)}\n`, ts.ScriptTarget.ES2022, true)
  const program = project.createProgram(file, source, options)
  const diagnostics = [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)]
  if (diagnostics.length) return { error: diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("\n") }
  const errors = project.resolutionErrors(program, source)
  if (errors.length) return { error: errors.map(e => e.message).join("\n") }

  const checker = program.getTypeChecker()
  const declaration = source.statements[0] as ts.ImportDeclaration
  const namespace = declaration.importClause!.namedBindings as ts.NamespaceImport
  const values = checker.getTypeAtLocation(namespace.name)
  const names = identifier === undefined ? values.getProperties().map(s => s.name).sort() : [identifier]
  const symbols: NpmSymbol[] = []
  for (const name of names) {
    if (symbols.length >= limit) break
    if (!name.startsWith(prefix) || !/^[a-z_][A-Za-z0-9_]*$/.test(name) || reserved.has(name)) continue
    // A type-only star re-export can appear in getProperties but fail value lookup.
    const exported = values.getProperty(name)
    if (!exported) continue
    const target = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported
    if (!(target.flags & ts.SymbolFlags.Value)) continue
    const signatures = checker.getTypeOfSymbol(target).getCallSignatures()
    if (!signatures.length) continue
    const flags = ts.TypeFormatFlags.NoTruncation |
      (signatures.length === 1 ? ts.TypeFormatFlags.WriteArrowStyleSignature : 0)
    const printed = signatures.map(s => checker.signatureToString(s, undefined, flags))
    const symbol: NpmSymbol = { name, type: printed.length === 1 ? printed[0]! : `{ ${printed.join("; ")} }` }
    const docs = documentation(target, checker, signatures) ?? (target !== exported ? documentation(exported, checker) : undefined)
    if (docs) symbol.documentation = docs
    const decl = target.valueDeclaration ?? target.declarations?.[0]
    if (decl) {
      const file = decl.getSourceFile()
      const position = (offset: number): Position => {
        const { line, character } = file.getLineAndCharacterOfPosition(offset)
        return [line + 1, character + 1]
      }
      symbol.definedAt = { name: realpath(file.fileName), start: position(decl.getStart(file)), end: position(decl.getEnd()) }
    }
    symbols.push(symbol)
  }
  return { symbols }
}
