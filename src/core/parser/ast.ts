import Parser from "web-tree-sitter";

export interface SymbolInfo {
  name: string;
  kind: string;
  line: number;
}

function addSymbol(
  exports: string[],
  symbols: SymbolInfo[],
  name: string,
  kind: string,
  node: Parser.SyntaxNode,
) {
  exports.push(name);
  symbols.push({
    name,
    kind,
    line: node.startPosition.row + 1,
  });
}

function mapJsDeclarationKind(nodeType: string): string {
  switch (nodeType) {
    case "function_declaration":
    case "generator_function_declaration":
      return "function";
    case "class_declaration":
    case "abstract_class_declaration":
      return "class";
    case "interface_declaration":
      return "interface";
    case "type_alias_declaration":
      return "type";
    case "enum_declaration":
      return "enum";
    case "module":
    case "internal_module":
      return "module";
    default:
      return nodeType.replace(/_declaration$/, "");
  }
}

const RUBY_IMPORT_METHODS = new Set(["require", "require_relative", "load", "import"]);
const JS_EXTENSIONS = new Set([".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts"]);
const PYTHON_EXTENSIONS = new Set([".py", ".pyi", ".pyw"]);
const JVM_EXTENSIONS = new Set([".java", ".kt", ".kts", ".scala", ".sc", ".sbt"]);
const CPP_EXTENSIONS = new Set([
  ".c",
  ".cpp",
  ".cc",
  ".c++",
  ".h",
  ".hpp",
  ".hh",
  ".hxx",
  ".h++",
  ".inl",
  ".ipp",
]);
const PHP_EXTENSIONS = new Set([".php", ".php5"]);
const RUBY_EXTENSIONS = new Set([".rb", ".gemspec", ".rake"]);
const ELIXIR_EXTENSIONS = new Set([".ex", ".exs"]);
const OCAML_EXTENSIONS = new Set([".ml", ".mli"]);
const OBJC_EXTENSIONS = new Set([".m", ".mm"]);

/**
 * Traverses a syntax node in pre-order without using call stack recursion.
 *
 * @param rootNode Tree-sitter root node to walk
 * @param callback Function called on each visited node. Return false to skip visiting its children.
 */
export function traverse(
  rootNode: Parser.SyntaxNode,
  callback: (node: Parser.SyntaxNode) => boolean | void,
) {
  const cursor = rootNode.walk();
  try {
    while (true) {
      const node = cursor.currentNode;
      const goDeeper = callback(node) !== false;

      if (goDeeper && cursor.gotoFirstChild()) {
        continue;
      }
      if (cursor.gotoNextSibling()) {
        continue;
      }
      let backtracking = true;
      while (backtracking) {
        if (!cursor.gotoParent()) {
          return;
        }
        if (cursor.gotoNextSibling()) {
          backtracking = false;
        }
      }
    }
  } finally {
    cursor.delete();
  }
}

function extractJs(tree: Parser.Tree) {
  const imports: string[] = [];
  const exports: string[] = [];
  const symbols: SymbolInfo[] = [];

  traverse(tree.rootNode, (node) => {
    if (node.type === "import_statement") {
      const sourceNode = node.childForFieldName("source");
      if (sourceNode) {
        imports.push(sourceNode.text.replace(/['"]/g, ""));
      }
      return false;
    }

    if (node.type === "call_expression") {
      const fn = node.childForFieldName("function");
      if (fn && fn.text === "require") {
        const args = node.childForFieldName("arguments");
        if (args) {
          const firstArg = args.namedChild(0);
          if (firstArg && (firstArg.type === "string" || firstArg.type === "string_literal")) {
            imports.push(firstArg.text.replace(/['"]/g, ""));
          }
        }
      }
    }

    if (node.type === "export_statement") {
      const sourceNode = node.childForFieldName("source");
      if (sourceNode) {
        imports.push(sourceNode.text.replace(/['"]/g, ""));
      }
      const declarationNode = node.childForFieldName("declaration");
      if (declarationNode) {
        if (
          declarationNode.type === "lexical_declaration" ||
          declarationNode.type === "variable_declaration"
        ) {
          for (let i = 0; i < declarationNode.childCount; i++) {
            const child = declarationNode.child(i);
            if (child && child.type === "variable_declarator") {
              const nameNode = child.childForFieldName("name");
              if (nameNode) addSymbol(exports, symbols, nameNode.text, "variable", child);
            }
          }
        } else {
          const nameNode =
            declarationNode.childForFieldName("name") || declarationNode.namedChild(0);
          if (nameNode) {
            addSymbol(
              exports,
              symbols,
              nameNode.text,
              mapJsDeclarationKind(declarationNode.type),
              declarationNode,
            );
          }
        }
      }
    }

    if (node.type === "export_specifier") {
      const nameNode =
        node.childForFieldName("alias") || node.childForFieldName("name") || node.namedChild(0);
      const exportStmt = node.parent?.parent;
      const isReExport =
        exportStmt?.type === "export_statement" && !!exportStmt.childForFieldName("source");
      if (nameNode) {
        addSymbol(exports, symbols, nameNode.text, isReExport ? "re-export" : "export", node);
      }
      return false;
    }

    if (node.type === "assignment_expression") {
      const left = node.childForFieldName("left");
      if (left) {
        if (left.text === "module.exports" || left.text === "exports") {
          const right = node.childForFieldName("right");
          if (right) {
            if (right.type === "identifier") {
              addSymbol(exports, symbols, right.text, "export", node);
            } else if (right.type === "assignment_expression") {
              const deepRight = right.childForFieldName("right");
              if (deepRight && deepRight.type === "identifier") {
                addSymbol(exports, symbols, deepRight.text, "export", node);
              }
            } else if (
              right.type === "function_expression" ||
              right.type === "function_declaration"
            ) {
              const name = right.childForFieldName("name");
              if (name) addSymbol(exports, symbols, name.text, "function", right);
            }
          }
        } else if (left.type === "member_expression") {
          const obj = left.childForFieldName("object");
          const prop = left.childForFieldName("property");
          if (obj && prop && (obj.text === "exports" || obj.text === "module.exports")) {
            addSymbol(exports, symbols, prop.text, "export", node);
          }
        }
      }
    }

    if (
      node.type === "class_body" ||
      node.type === "object" ||
      node.type === "array" ||
      node.type === "statement_block"
    ) {
      return false;
    }
  });

  return { imports, exports, symbols };
}

function extractPython(tree: Parser.Tree) {
  const imports: string[] = [];
  const exports: string[] = [];

  traverse(tree.rootNode, (node) => {
    if (node.type === "import_statement") {
      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        if (child && child.type === "dotted_name") {
          imports.push(child.text);
        }
      }
      return false;
    }
    if (node.type === "import_from_statement") {
      const moduleNode = node.childForFieldName("module") || node.namedChild(0);
      if (moduleNode) {
        imports.push(moduleNode.text);
      }
      return false;
    }
    if (node.type === "class_definition" || node.type === "function_definition") {
      if (node.parent?.type === "module") {
        const nameNode = node.childForFieldName("name");
        if (nameNode) {
          const name = nameNode.text;
          if (!name.startsWith("_")) {
            exports.push(name);
          }
        }
      }
      return false;
    }
  });

  return { imports, exports };
}

function extractGo(tree: Parser.Tree) {
  const imports: string[] = [];
  const exports: string[] = [];

  traverse(tree.rootNode, (node) => {
    if (node.type === "import_spec") {
      const pathNode = node.childForFieldName("path");
      if (pathNode) {
        imports.push(pathNode.text.replace(/['"]/g, ""));
      }
      return false;
    }
    if (
      node.type === "function_declaration" ||
      node.type === "type_spec" ||
      node.type === "value_spec"
    ) {
      const nameNode = node.childForFieldName("name");
      if (nameNode && /^[A-Z]/.test(nameNode.text)) {
        exports.push(nameNode.text);
      }
      return false;
    }
  });

  return { imports, exports };
}

function extractRust(tree: Parser.Tree) {
  const imports: string[] = [];
  const exports: string[] = [];

  traverse(tree.rootNode, (node) => {
    if (node.type === "use_declaration") {
      const pathNode = node.namedChild(0);
      if (pathNode) {
        imports.push(pathNode.text);
      }
      return false;
    }
    if (
      node.type === "function_item" ||
      node.type === "struct_item" ||
      node.type === "enum_item" ||
      node.type === "type_item" ||
      node.type === "trait_item" ||
      node.type === "mod_item"
    ) {
      let isPublic = false;
      for (let i = 0; i < node.childCount; i++) {
        if (node.child(i)?.type === "visibility_modifier") {
          isPublic = true;
          break;
        }
      }
      if (isPublic) {
        const nameNode = node.childForFieldName("name");
        if (nameNode) {
          exports.push(nameNode.text);
        }
      }
      return false;
    }
  });

  return { imports, exports };
}

function extractJvm(tree: Parser.Tree) {
  const imports: string[] = [];
  const exports: string[] = [];

  traverse(tree.rootNode, (node) => {
    if (node.type === "import_declaration") {
      const nameNode = node.childForFieldName("name") || node.namedChild(0);
      if (nameNode) imports.push(nameNode.text);
      return false;
    }
    if (
      node.type === "class_declaration" ||
      node.type === "class_definition" ||
      node.type === "interface_declaration" ||
      node.type === "interface_definition" ||
      node.type === "enum_declaration" ||
      node.type === "enum_definition" ||
      node.type === "object_declaration" ||
      node.type === "object_definition" ||
      node.type === "trait_declaration" ||
      node.type === "trait_definition"
    ) {
      const nameNode = node.childForFieldName("name");
      if (nameNode) exports.push(nameNode.text);
      return false;
    }
  });

  return { imports, exports };
}

function extractCpp(tree: Parser.Tree) {
  const imports: string[] = [];
  const exports: string[] = [];

  traverse(tree.rootNode, (node) => {
    if (node.type === "preproc_include") {
      const pathNode = node.childForFieldName("path") || node.namedChild(0);
      if (pathNode) {
        imports.push(pathNode.text.replace(/['"<>]/g, ""));
      }
      return false;
    }
    if (
      node.type === "class_specifier" ||
      node.type === "struct_specifier" ||
      node.type === "namespace_definition"
    ) {
      const nameNode = node.childForFieldName("name");
      if (nameNode) exports.push(nameNode.text);
      if (node.type === "class_specifier" || node.type === "struct_specifier") {
        return false;
      }
    }
  });

  return { imports, exports };
}

function extractCsharp(tree: Parser.Tree) {
  const imports: string[] = [];
  const exports: string[] = [];

  traverse(tree.rootNode, (node) => {
    if (node.type === "using_directive") {
      const nameNode = node.namedChild(0);
      if (nameNode) {
        imports.push(nameNode.text.replace(/;/g, "").trim());
      }
      return false;
    }
    if (
      node.type === "class_declaration" ||
      node.type === "interface_declaration" ||
      node.type === "struct_declaration" ||
      node.type === "enum_declaration" ||
      node.type === "record_declaration" ||
      node.type === "namespace_declaration"
    ) {
      const nameNode = node.childForFieldName("name") || node.namedChild(0);
      if (nameNode) exports.push(nameNode.text);
      if (node.type !== "namespace_declaration") {
        return false;
      }
    }
  });

  return { imports, exports };
}

function extractSwift(tree: Parser.Tree) {
  const imports: string[] = [];
  const exports: string[] = [];

  traverse(tree.rootNode, (node) => {
    if (node.type === "import_declaration") {
      const pathNode = node.namedChild(0);
      if (pathNode) imports.push(pathNode.text);
      return false;
    }
    if (
      node.type === "class_declaration" ||
      node.type === "struct_declaration" ||
      node.type === "protocol_declaration" ||
      node.type === "enum_declaration" ||
      node.type === "actor_declaration" ||
      node.type === "extension_declaration"
    ) {
      const nameNode = node.childForFieldName("name") || node.namedChild(0);
      if (nameNode) exports.push(nameNode.text);
      return false;
    }
  });

  return { imports, exports };
}

function extractPhp(tree: Parser.Tree) {
  const imports: string[] = [];
  const exports: string[] = [];

  traverse(tree.rootNode, (node) => {
    if (node.type === "namespace_use_clause") {
      const nameNode = node.namedChild(0);
      if (nameNode) imports.push(nameNode.text);
      return false;
    }
    if (
      node.type === "class_declaration" ||
      node.type === "interface_declaration" ||
      node.type === "trait_declaration" ||
      node.type === "enum_declaration" ||
      node.type === "namespace_definition"
    ) {
      const nameNode = node.childForFieldName("name") || node.namedChild(0);
      if (nameNode) exports.push(nameNode.text);
      if (node.type !== "namespace_definition") {
        return false;
      }
    }
  });

  return { imports, exports };
}

function extractRuby(tree: Parser.Tree) {
  const imports: string[] = [];
  const exports: string[] = [];

  traverse(tree.rootNode, (node) => {
    if (node.type === "call" && RUBY_IMPORT_METHODS.has(node.namedChild(0)?.text ?? "")) {
      const argList = node.namedChild(1);
      if (argList) {
        const firstArg = argList.namedChild(0);
        if (firstArg) {
          imports.push(firstArg.text.replace(/['"]/g, ""));
        }
      }
      return false;
    }
    if (node.type === "class" || node.type === "module") {
      const nameNode = node.childForFieldName("name") || node.namedChild(0);
      if (nameNode) exports.push(nameNode.text);
      return false;
    }
  });

  return { imports, exports };
}

function findNamedChildByType(
  node: Parser.SyntaxNode,
  type: string,
): Parser.SyntaxNode | null {
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child && child.type === type) {
      return child;
    }
  }
  return null;
}

function extractZig(tree: Parser.Tree) {
  const imports: string[] = [];
  const exports: string[] = [];
  const symbols: SymbolInfo[] = [];

  traverse(tree.rootNode, (node) => {
    if (node.type === "builtin_function") {
      const id = findNamedChildByType(node, "builtin_identifier");
      if (id?.text === "@import") {
        const args = findNamedChildByType(node, "arguments");
        if (args) {
          const raw = args.text.replace(/^\(\s*["']|["']\s*\)$/g, "").trim();
          if (raw) imports.push(raw);
        }
      }
      return false;
    }

    if (node.parent?.type === "source_file" && /^pub\b/.test(node.text)) {
      if (node.type === "function_declaration") {
        const nameNode = findNamedChildByType(node, "identifier");
        if (nameNode) {
          addSymbol(exports, symbols, nameNode.text, "function", node);
        }
      } else if (node.type === "variable_declaration") {
        const nameNode = findNamedChildByType(node, "identifier");
        if (nameNode) {
          let kind = "const";
          if (findNamedChildByType(node, "struct_declaration")) kind = "struct";
          else if (findNamedChildByType(node, "enum_declaration")) kind = "enum";
          else if (findNamedChildByType(node, "union_declaration")) kind = "union";
          else if (findNamedChildByType(node, "error_set_declaration")) kind = "error";
          addSymbol(exports, symbols, nameNode.text, kind, node);
        }
      }
    }
  });

  return { imports, exports, symbols };
}

function extractLua(tree: Parser.Tree) {
  const imports: string[] = [];
  const exports: string[] = [];
  const symbols: SymbolInfo[] = [];

  traverse(tree.rootNode, (node) => {
    if (node.type === "call") {
      const fn = node.childForFieldName("function") || node.namedChild(0);
      if (fn?.text === "require") {
        const args = node.childForFieldName("arguments") || findNamedChildByType(node, "argument_list");
        const exprList = args ? findNamedChildByType(args, "expression_list") : null;
        const strNode =
          (exprList ? findNamedChildByType(exprList, "string") : null) ||
          (args ? findNamedChildByType(args, "string") : null) ||
          findNamedChildByType(node, "string");
        if (strNode) {
          imports.push(strNode.text.replace(/^['"]|['"]$/g, ""));
        }
      }
      return false;
    }

    // tree-sitter-lua 0.x occasionally parses `require("mod")` as an ERROR node followed by expression_list
    if (node.type === "local_variable_declaration") {
      const errNode = findNamedChildByType(node, "ERROR");
      if (errNode && errNode.text.includes("require")) {
        const exprList = findNamedChildByType(node, "expression_list");
        const strNode = exprList ? findNamedChildByType(exprList, "string") : null;
        if (strNode) {
          imports.push(strNode.text.replace(/^['"]|['"]$/g, ""));
        }
      }
    }

    if (node.type === "function_definition_statement") {
      const idNode = findNamedChildByType(node, "identifier");
      if (idNode) {
        addSymbol(exports, symbols, idNode.text, "function", node);
      } else {
        const varNode = findNamedChildByType(node, "variable");
        if (varNode && varNode.namedChildCount > 0) {
          const propNode = varNode.namedChild(varNode.namedChildCount - 1);
          if (propNode) {
            addSymbol(exports, symbols, propNode.text, "function", node);
          }
        }
      }
      return false;
    }
  });

  return { imports, exports, symbols };
}

const ELIXIR_IMPORT_CALLS = new Set(["alias", "import", "use", "require"]);

function extractElixir(tree: Parser.Tree) {
  const imports: string[] = [];
  const exports: string[] = [];
  const symbols: SymbolInfo[] = [];

  traverse(tree.rootNode, (node) => {
    if (node.type !== "call") return;

    const target = node.childForFieldName("target") || findNamedChildByType(node, "identifier");
    const targetName = target?.text;
    if (!targetName) return;

    const args = findNamedChildByType(node, "arguments");
    if (!args) return;

    if (ELIXIR_IMPORT_CALLS.has(targetName)) {
      const firstArg = args.namedChild(0);
      if (firstArg) {
        imports.push(firstArg.text);
      }
      return false;
    }

    if (targetName === "defmodule" || targetName === "defprotocol") {
      const nameNode = args.namedChild(0);
      if (nameNode) {
        addSymbol(
          exports,
          symbols,
          nameNode.text,
          targetName === "defprotocol" ? "protocol" : "module",
          node,
        );
      }
    } else if (targetName === "def" || targetName === "defmacro" || targetName === "defdelegate") {
      const firstArg = args.namedChild(0);
      if (firstArg) {
        const nameNode =
          firstArg.type === "call"
            ? firstArg.childForFieldName("target") || findNamedChildByType(firstArg, "identifier")
            : firstArg;
        if (nameNode && nameNode.type === "identifier") {
          addSymbol(
            exports,
            symbols,
            nameNode.text,
            targetName === "defmacro" ? "macro" : "function",
            node,
          );
        }
      }
      return false;
    } else if (targetName === "defp" || targetName === "defmacrop") {
      return false;
    }
  });

  return { imports, exports, symbols };
}

function extractSolidity(tree: Parser.Tree) {
  const imports: string[] = [];
  const exports: string[] = [];
  const symbols: SymbolInfo[] = [];

  traverse(tree.rootNode, (node) => {
    if (node.type === "import_directive") {
      const strNode = findNamedChildByType(node, "string");
      if (strNode) {
        imports.push(strNode.text.replace(/^['"]|['"]$/g, ""));
      }
      return false;
    }

    let kind: string | null = null;
    switch (node.type) {
      case "contract_declaration":
        kind = "contract";
        break;
      case "interface_declaration":
        kind = "interface";
        break;
      case "library_declaration":
        kind = "library";
        break;
      case "struct_declaration":
        kind = "struct";
        break;
      case "enum_declaration":
        kind = "enum";
        break;
    }

    if (kind) {
      const nameNode = node.childForFieldName("name") || findNamedChildByType(node, "identifier");
      if (nameNode) {
        addSymbol(exports, symbols, nameNode.text, kind, node);
      }
      if (kind === "struct" || kind === "enum") {
        return false;
      }
    }
  });

  return { imports, exports, symbols };
}

function extractOcaml(tree: Parser.Tree) {
  const imports: string[] = [];
  const exports: string[] = [];
  const symbols: SymbolInfo[] = [];

  traverse(tree.rootNode, (node) => {
    if (node.type === "open_module" || node.type === "include_module") {
      const modPath = findNamedChildByType(node, "module_path");
      if (modPath) {
        imports.push(modPath.text);
      }
      return false;
    }

    const isTopLevel =
      node.parent?.type === "compilation_unit" ||
      node.parent?.type === "structure" ||
      node.parent?.type === "signature";
    if (!isTopLevel) return;

    if (node.type === "value_definition") {
      const binding = findNamedChildByType(node, "let_binding");
      const nameNode = binding ? findNamedChildByType(binding, "value_name") : null;
      if (nameNode) {
        addSymbol(exports, symbols, nameNode.text, "function", node);
      }
    } else if (node.type === "value_specification") {
      const nameNode = findNamedChildByType(node, "value_name");
      if (nameNode) {
        addSymbol(exports, symbols, nameNode.text, "value", node);
      }
    } else if (node.type === "type_definition") {
      const binding = findNamedChildByType(node, "type_binding");
      const nameNode = binding ? findNamedChildByType(binding, "type_constructor") : null;
      if (nameNode) {
        addSymbol(exports, symbols, nameNode.text, "type", node);
      }
    } else if (node.type === "module_definition") {
      const binding = findNamedChildByType(node, "module_binding");
      const nameNode = binding ? findNamedChildByType(binding, "module_name") : null;
      if (nameNode) {
        addSymbol(exports, symbols, nameNode.text, "module", node);
      }
    } else if (node.type === "module_type_definition") {
      const nameNode = findNamedChildByType(node, "module_type_name");
      if (nameNode) {
        addSymbol(exports, symbols, nameNode.text, "module_type", node);
      }
    }
  });

  return { imports, exports, symbols };
}

function extractObjc(tree: Parser.Tree) {
  const imports: string[] = [];
  const exports: string[] = [];
  const symbols: SymbolInfo[] = [];

  traverse(tree.rootNode, (node) => {
    if (node.type === "preproc_include") {
      const pathNode = node.childForFieldName("path") || node.namedChild(0);
      if (pathNode) {
        imports.push(pathNode.text.replace(/['"<>]/g, ""));
      }
      return false;
    }

    if (node.type === "module_import") {
      const idNode = findNamedChildByType(node, "identifier");
      if (idNode) {
        imports.push(idNode.text);
      }
      return false;
    }

    if (node.type === "class_interface" || node.type === "class_implementation") {
      const nameNode = node.childForFieldName("name") || findNamedChildByType(node, "identifier");
      if (nameNode) {
        addSymbol(exports, symbols, nameNode.text, "class", node);
      }
      return false;
    }

    if (node.type === "protocol_declaration") {
      const nameNode = node.childForFieldName("name") || findNamedChildByType(node, "identifier");
      if (nameNode) {
        addSymbol(exports, symbols, nameNode.text, "protocol", node);
      }
      return false;
    }
  });

  return { imports, exports, symbols };
}

/**
 * Extracts imports and exports from a tree-sitter Tree.
 * Filters by Rust visibility ('pub') and Python module-level names.
 *
 * @param ext File extension
 * @param tree Parsed syntax tree
 * @returns Imports and exports lists
 */
export function extractASTData(
  ext: string,
  tree: Parser.Tree,
): { imports: string[]; exports: string[]; symbols: SymbolInfo[] } {
  let result: { imports: string[]; exports: string[]; symbols?: SymbolInfo[] };

  if (JS_EXTENSIONS.has(ext)) {
    result = extractJs(tree);
  } else if (PYTHON_EXTENSIONS.has(ext)) {
    result = extractPython(tree);
  } else if (ext === ".go") {
    result = extractGo(tree);
  } else if (ext === ".rs") {
    result = extractRust(tree);
  } else if (JVM_EXTENSIONS.has(ext)) {
    result = extractJvm(tree);
  } else if (CPP_EXTENSIONS.has(ext)) {
    result = extractCpp(tree);
  } else if (ext === ".cs") {
    result = extractCsharp(tree);
  } else if (ext === ".swift") {
    result = extractSwift(tree);
  } else if (PHP_EXTENSIONS.has(ext)) {
    result = extractPhp(tree);
  } else if (RUBY_EXTENSIONS.has(ext)) {
    result = extractRuby(tree);
  } else if (ext === ".zig") {
    result = extractZig(tree);
  } else if (ext === ".lua") {
    result = extractLua(tree);
  } else if (ELIXIR_EXTENSIONS.has(ext)) {
    result = extractElixir(tree);
  } else if (ext === ".sol") {
    result = extractSolidity(tree);
  } else if (OCAML_EXTENSIONS.has(ext)) {
    result = extractOcaml(tree);
  } else if (OBJC_EXTENSIONS.has(ext)) {
    result = extractObjc(tree);
  } else {
    result = { imports: [], exports: [] };
  }

  const seenSymbols = new Map<string, SymbolInfo>();
  for (const sym of result.symbols || []) {
    if (!seenSymbols.has(sym.name)) {
      seenSymbols.set(sym.name, sym);
    }
  }

  return {
    imports: Array.from(new Set(result.imports)),
    exports: Array.from(new Set(result.exports)),
    symbols: Array.from(seenSymbols.values()),
  };
}

export const astExtensions = new Set([
  ...JS_EXTENSIONS,
  ...PYTHON_EXTENSIONS,
  ".go",
  ".rs",
  ...JVM_EXTENSIONS,
  ...CPP_EXTENSIONS,
  ".cs",
  ".swift",
  ...PHP_EXTENSIONS,
  ...RUBY_EXTENSIONS,
  ".zig",
  ".lua",
  ...ELIXIR_EXTENSIONS,
  ".sol",
  ...OCAML_EXTENSIONS,
  ...OBJC_EXTENSIONS,
]);
