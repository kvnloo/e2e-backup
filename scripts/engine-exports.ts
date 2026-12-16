import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { transformSync, type JsPlugin } from '@swc-next/transformer';

/** Only the two public engine entry points have a floor checked here. */
function isEngine(module: unknown): module is string {
  return module === 'e2e/engine' || module === '@e2e-dev/core/engine';
}

/** Read ESM bindings before SWC removes unused imports and TypeScript syntax. */
function visit(source: string, visitor: JsPlugin['visitor']) {
  transformSync(source, { filename: 'engine.ts', plugins: [{ name: 'engine-bindings', visitor }] });
}

/** Runtime dependencies on the two engine entry points, including named re-exports. */
export function engineImports(dir: string, problems: string[]) {
  const imports = new Map<string, Set<string>>();
  function add(module: string, name: string) {
    if (!isEngine(module)) return;
    const peer = module.slice(0, -'/engine'.length);
    const names = imports.get(peer) ?? new Set<string>();
    names.add(name);
    imports.set(peer, names);
  }
  for (const file of globSync('src/**/*.ts', { cwd: dir })) {
    const source = readFileSync(join(dir, file), 'utf8');
    if (!source.includes('e2e/engine') && !source.includes('@e2e-dev/core/engine')) continue;
    function unsupported(module: string) {
      problems.push(`${join(dir, file)}: cannot verify exports from ${module}. Use named imports.`);
    }
    visit(source, {
      ImportDeclaration(node) {
        if (node.importKind === 'type' || !isEngine(node.source.value)) return;
        for (const spec of node.specifiers) {
          if (spec.type !== 'ImportSpecifier') unsupported(node.source.value);
          else if (spec.importKind !== 'type') {
            add(node.source.value, spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value);
          }
        }
      },
      ImportExpression(node) {
        const specifier = node.source;
        if (specifier.type === 'Literal' && isEngine(specifier.value)) unsupported(specifier.value);
        if (specifier.type === 'TemplateLiteral' && specifier.expressions.length === 0) {
          const module = specifier.quasis[0]?.value.cooked;
          if (isEngine(module)) unsupported(module);
        }
      },
      ExportAllDeclaration(node) {
        if (node.exportKind !== 'type' && node.exported && isEngine(node.source.value)) unsupported(node.source.value);
      },
      ExportNamedDeclaration(node) {
        if (node.exportKind === 'type' || !node.source) return;
        for (const spec of node.specifiers) {
          if (spec.exportKind !== 'type') add(node.source.value, spec.local.type === 'Identifier' ? spec.local.name : spec.local.value);
        }
      },
    });
  }
  return imports;
}

/** The runtime surface at the floor. Since the split, e2e forwards the same release of core. */
export function engineExports(peer: string, read: (file: string) => string | undefined): Set<string> {
  const file = `packages/${peer === 'e2e' ? 'e2e' : 'core'}/src/engine/index.ts`;
  const source = read(file);
  if (source === undefined) throw new Error(`Cannot read ${file} at the peer floor`);
  const names = new Set<string>();
  let forwardsCore = false;
  visit(source, {
    ExportAllDeclaration(node) {
      if (node.source.value === '@e2e-dev/core/engine' && node.exportKind !== 'type') forwardsCore = true;
    },
    ExportNamedDeclaration(node) {
      if (node.exportKind === 'type') return;
      for (const spec of node.specifiers) {
        if (spec.exportKind !== 'type') names.add(spec.exported.type === 'Identifier' ? spec.exported.name : spec.exported.value);
      }
      const decl = node.declaration;
      if ((decl?.type === 'FunctionDeclaration' || decl?.type === 'ClassDeclaration') && decl.id) names.add(decl.id.name);
      if (decl?.type === 'VariableDeclaration') {
        for (const { id } of decl.declarations) if (id.type === 'Identifier') names.add(id.name);
      }
    },
  });
  if (peer === 'e2e' && forwardsCore) {
    for (const name of engineExports('@e2e-dev/core', read)) names.add(name);
  }
  return names;
}
