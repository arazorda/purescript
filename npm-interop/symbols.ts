import ts from "typescript"
import { messageOf, type NpmProject } from "./project.ts"
import type { NpmSymbol, Response } from "./protocol.ts"

// Callable exports PureScript can name, resolved as the compiler does.
export function lookup(project: NpmProject, directory: string, specifier: string, prefix: string): Response {
  const { program, source } = project.open(directory, `import * as npm from ${JSON.stringify(specifier)}`)
  const [error] = ts.getPreEmitDiagnostics(program, source)
  if (error) return { tag: "failed", errors: [{ call: 0, message: messageOf(error) }] }

  const checker = program.getTypeChecker()
  const module = checker.getSymbolAtLocation((source.statements[0] as ts.ImportDeclaration).moduleSpecifier)!
  // The namespace object has no properties for type-only exports.
  const namespace = checker.getTypeOfSymbol(module)
  const symbols: NpmSymbol[] = []
  for (const exported of checker.getExportsOfModule(module)) {
    const { name } = exported
    if (!name.startsWith(prefix) || !/^[a-z_]/.test(name) || !checker.getPropertyOfType(namespace, name)) continue
    const target = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported
    const type = checker.getTypeOfSymbol(target)
    const declaration = target.valueDeclaration
    if (!declaration || !type.getCallSignatures().length) continue
    const file = declaration.getSourceFile()
    const position = (offset: number): [number, number] => {
      const { line, character } = file.getLineAndCharacterOfPosition(offset)
      return [line + 1, character + 1]
    }
    symbols.push({
      name,
      type: checker.typeToString(type, undefined, ts.TypeFormatFlags.NoTruncation),
      documentation: [ts.displayPartsToString(target.getDocumentationComment(checker)),
        ...target.getJsDocTags(checker).map(tag => `@${tag.name} ${ts.displayPartsToString(tag.text)}`)].join("\n").trim(),
      definedAt: { name: file.fileName, start: position(declaration.getStart(file)), end: position(declaration.getEnd()) },
    })
  }
  return { tag: "symbols", symbols: symbols.sort((a, b) => a.name < b.name ? -1 : 1) }
}
