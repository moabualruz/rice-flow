// Portability check for the standards engine family (ADR 0001 section 1, plan gate G8). A portable package runs in the
// Temporal workflow sandbox, on web and on native: its runtime import closure may hold only relative files, other portable
// workspace packages and modules it names in allowedModules, and no Node built-in, DOM or host global.
//
// A package opts in through its manifest:
//   "riceFlow": { "portable": { "entries": ["src/index.ts"], "allowedModules": ["@temporalio/workflow"] } }
// Type-only imports and exports have no runtime closure and are ignored.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import ts from 'typescript';

/** Packages ADR 0001 names as portable; each must declare its portable entries once it exists. */
export const expectedPortablePackages = ['feel', 'juel', 'dmn', 'bpmn', 'bpmn-runtime', 'bpmn-temporal'];

export const hostGlobals = new Set([
  'process',
  'Buffer',
  'require',
  'module',
  '__dirname',
  '__filename',
  'global',
  'setImmediate',
  'window',
  'document',
  'navigator',
  'localStorage',
  'sessionStorage',
]);

const packageName = (specifier) => (specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]);

function runtimeImports(source) {
  const found = [];
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && !node.importClause?.isTypeOnly) found.push(node.moduleSpecifier.text);
    else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) && !node.isTypeOnly) found.push(node.moduleSpecifier.text);
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [argument] = node.arguments;
      found.push(argument && ts.isStringLiteral(argument) ? argument.text : '<dynamic import>');
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function hostGlobalUses(source, label) {
  const uses = [];
  const visit = (node) => {
    if (ts.isIdentifier(node) && hostGlobals.has(node.text)) {
      const parent = node.parent;
      const isName =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        ((ts.isPropertyAssignment(parent) || ts.isPropertySignature(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent)) && parent.name === node);
      if (!isName) uses.push(`${label} uses host global ${node.text}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return uses;
}

const resolveRelative = (file, specifier) => {
  const base = resolve(dirname(file), specifier);
  return [base.replace(/\.js$/, '.ts'), base.replace(/\.js$/, '.tsx'), base, `${base}.ts`, join(base, 'index.ts')].find(
    (candidate) => existsSync(candidate) && !candidate.endsWith('/'),
  );
};

/**
 * Checks the runtime closure of each entry. Returns { files, problems }; files are package-relative.
 * `portableWorkspace` names the other workspace packages that are themselves portable (checked on their own).
 */
export function checkPortableClosure(packageDir, { entries, allowedModules = [], portableWorkspace = [] }) {
  const allowed = new Set([...allowedModules, ...portableWorkspace]);
  const seen = new Set();
  const problems = [];
  const pending = entries.map((entry) => join(packageDir, entry));
  for (const entry of pending) if (!existsSync(entry)) problems.push(`entry ${relative(packageDir, entry)} does not exist`);
  while (pending.length > 0) {
    const file = pending.pop();
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    if (file.endsWith('.json') || file.endsWith('.d.ts')) continue;
    const label = relative(packageDir, file);
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true, file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS);
    for (const specifier of runtimeImports(source)) {
      if (specifier.startsWith('./') || specifier.startsWith('../')) {
        const target = resolveRelative(file, specifier);
        if (!target) {
          problems.push(`${label} imports unresolved ${specifier}`);
          continue;
        }
        const inside = relative(packageDir, target);
        if (inside.startsWith('..') || isAbsolute(inside)) problems.push(`${label} imports outside the package: ${specifier}`);
        else pending.push(target);
      } else if (specifier.startsWith('node:')) {
        problems.push(`${label} imports Node built-in ${specifier}`);
      } else if (!allowed.has(packageName(specifier))) {
        problems.push(`${label} imports ${specifier}, which is neither a portable workspace package nor in allowedModules`);
      }
    }
    problems.push(...hostGlobalUses(source, label));
  }
  return { files: [...seen].map((file) => relative(packageDir, file)).sort(), problems };
}

/** Workspace packages with their manifests, keyed by directory name under packages/. */
export function workspacePackages(root) {
  const dir = join(root, 'packages');
  return readdirSync(dir)
    .filter((name) => existsSync(join(dir, name, 'package.json')))
    .sort()
    .map((name) => ({ name, dir: join(dir, name), manifest: JSON.parse(readFileSync(join(dir, name, 'package.json'), 'utf8')) }));
}

/** Every portability problem in the workspace: missing declarations of expected packages and closure violations. */
export function checkWorkspacePortability(root) {
  const packages = workspacePackages(root);
  const portable = packages.filter((pkg) => pkg.manifest.riceFlow?.portable);
  const portableWorkspace = portable.map((pkg) => pkg.manifest.name);
  const problems = [];
  for (const pkg of packages) {
    if (expectedPortablePackages.includes(pkg.name) && !pkg.manifest.riceFlow?.portable) problems.push(`packages/${pkg.name} must declare riceFlow.portable entries (ADR 0001)`);
  }
  const checked = [];
  for (const pkg of portable) {
    const declaration = pkg.manifest.riceFlow.portable;
    if (!Array.isArray(declaration.entries) || declaration.entries.length === 0) {
      problems.push(`packages/${pkg.name} riceFlow.portable lists no entries`);
      continue;
    }
    const result = checkPortableClosure(pkg.dir, { ...declaration, portableWorkspace: portableWorkspace.filter((name) => name !== pkg.manifest.name) });
    problems.push(...result.problems.map((problem) => `packages/${pkg.name}: ${problem}`));
    checked.push(pkg.name);
  }
  return { checked, problems };
}
