import ts from "typescript"
import { messageOf, type NpmProject } from "./project.ts"
import type { NpmSymbol, Response } from "./protocol.ts"

// Callable exports PureScript can name, resolved as the compiler does.
export function lookup(project: NpmProject, directory: string, specifier: string, prefix: string, sourceDirectory?: string): Response {
  const { program, source } = project.open(directory, `import * as npm from ${JSON.stringify(specifier)}`, specifier.startsWith("node:"), sourceDirectory)
  // CJS `export = fn` packages reject `import * as` (TS2497) even though `default` is importable in ESM.
  const error = ts.getPreEmitDiagnostics(program, source).find(diagnostic => diagnostic.code !== 2497)
  if (error) return { tag: "failed", errors: [{ call: 0, message: messageOf(error) }] }

  const checker = program.getTypeChecker()
  const module = checker.getSymbolAtLocation((source.statements[0] as ts.ImportDeclaration).moduleSpecifier)!
  // The namespace object has no properties for type-only exports.
  const namespace = checker.getTypeOfSymbol(module)
  const symbols: NpmSymbol[] = []
  const add = (name: string, exported: ts.Symbol) => {
    const target = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported
    const type = checker.getTypeOfSymbol(target)
    const declaration = target.valueDeclaration
    if (!declaration || !type.getCallSignatures().length) return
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
  for (const exported of checker.getExportsOfModule(module)) {
    const { name } = exported
    if (!name.startsWith(prefix) || !/^[a-z_]/.test(name) || !checker.getPropertyOfType(namespace, name)) continue
    add(name, exported)
  }
  // CJS `export = fn` declarations are importable as `default` in ESM.
  const exportEquals = module.exports?.get("export=" as ts.__String)
  if (exportEquals && "default".startsWith(prefix) && !symbols.some(s => s.name === "default")) {
    add("default", exportEquals)
  }
  return { tag: "symbols", symbols: symbols.sort((a, b) => a.name < b.name ? -1 : 1) }
}
