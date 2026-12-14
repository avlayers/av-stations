import { existsSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { packages, filesIn, buildOrder, root } from './workspace.mjs';

const allowed = {
  geography: [],
  contracts: ['geography'],
  providers: ['geography', 'contracts'],
  client: ['geography', 'contracts'],
};
const server = new Set(['providers']);
const nodeBuiltins = new Set(builtinModules.map(mod => mod.replace(/^node:/, '')));

function isNodeBuiltin(specifier) {
  if (specifier.startsWith('node:')) return true;
  const bare = specifier.split('/')[0];
  return nodeBuiltins.has(bare);
}

function packageNameOf(specifier) {
  return specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];
}

export function extractSvelteScripts(raw) {
  const scripts = [];
  const pattern = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = pattern.exec(raw)) !== null) {
    scripts.push(match[1]);
  }
  return scripts;
}

export function scanTypeScriptSource(path, raw, { rootDir = root, checkStrictSyntax = true } = {}) {
  const errors = [];
  const imports = [];
  const isSvelte = path.endsWith('.svelte');
  const snippets = isSvelte ? extractSvelteScripts(raw) : [raw];
  const rel = relative(rootDir, path);

  for (const snippet of snippets) {
    if (checkStrictSyntax && /@ts-(?:nocheck|ignore)\b/.test(snippet)) {
      errors.push(`${rel}: suppresses type checking`);
    }
    const source = ts.createSourceFile(isSvelte ? `${path}.ts` : path, snippet, ts.ScriptTarget.Latest, true);
    const walk = node => {
      if (checkStrictSyntax && node.kind === ts.SyntaxKind.AnyKeyword) {
        errors.push(`${rel}: use a checked type or unknown instead of any`);
      }
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
        imports.push(node.moduleSpecifier.text);
      }
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
        imports.push(node.arguments[0].text);
      }
      if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
        imports.push(node.argument.literal.text);
      }
      ts.forEachChild(node, walk);
    };
    walk(source);
  }
  return { imports, errors };
}

function checkPublicEntry(specifier, label, workspacePackages, errors) {
  const dependency = packageNameOf(specifier);
  const local = workspacePackages.find(pkg => pkg.manifest.name === dependency);
  if (!local) return;
  const subpath = specifier === dependency ? '.' : `.${specifier.slice(dependency.length)}`;
  if (!Object.hasOwn(local.manifest.exports ?? {}, subpath)) {
    errors.push(`${label}: private package entry ${specifier}`);
  }
}

export function checkSurfaceBoundaries({
  name,
  directory,
  files,
  allowedStations,
  allowNodeBuiltins = false,
  allowedExternals = null,
  workspacePackages = packages,
  rootDir = root,
}) {
  const errors = [];
  const dirPrefix = resolve(directory) + sep;
  for (const path of files) {
    const raw = readFileSync(path, 'utf8');
    const scanned = scanTypeScriptSource(path, raw, { rootDir, checkStrictSyntax: true });
    errors.push(...scanned.errors);

    for (const specifier of scanned.imports) {
      const label = `${relative(rootDir, path)}: ${specifier}`;
      if (specifier.startsWith('.')) {
        const target = resolve(path, '..', specifier);
        if (!target.startsWith(dirPrefix) && target !== resolve(directory)) {
          errors.push(`${name} imports outside its source tree (${label})`);
        }
        continue;
      }
      if (isNodeBuiltin(specifier)) {
        if (!allowNodeBuiltins) {
          errors.push(`${name} has a server/Node dependency (${label})`);
        }
        continue;
      }
      if (specifier.startsWith('@stations/')) {
        const shortName = packageNameOf(specifier).replace('@stations/', '');
        if (!allowedStations.includes(shortName)) {
          errors.push(`${name}: forbidden dependency ${packageNameOf(specifier)} (${label})`);
        }
        checkPublicEntry(specifier, `${name} (${label})`, workspacePackages, errors);
        continue;
      }
      if (allowedExternals) {
        const pkg = packageNameOf(specifier);
        const permitted = allowedExternals.some(rule =>
          typeof rule === 'string' ? pkg === rule : rule.test(specifier),
        );
        if (!permitted) {
          errors.push(`${name} has an undeclared dependency (${label})`);
        }
      }
    }
  }
  return errors;
}

export function checkWorkspaceBoundaries(rootDir = root, workspacePackages = packages) {
  const errors = [];
  if (rootDir === root) buildOrder();

  for (const { manifest, directory } of workspacePackages) {
    const name = manifest.name.replace('@stations/', '');
    const config = ts.readConfigFile(resolve(directory, 'tsconfig.json'), ts.sys.readFile);
    const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, directory);
    if (!options.strict || options.noImplicitAny === false || options.allowJs) {
      errors.push(`${manifest.name}: packages require strict TypeScript`);
    }
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      if (dependency.startsWith('@stations/') && !allowed[name]?.includes(dependency.replace('@stations/', ''))) {
        errors.push(`${manifest.name}: forbidden dependency ${dependency}`);
      }
    }
    for (const path of filesIn(resolve(directory, 'src')).filter(path => /\.[cm]?[jt]sx?$/.test(path))) {
      if (/\.[cm]?jsx?$/.test(path)) {
        errors.push(`${relative(rootDir, path)}: toolkit implementation must be TypeScript`);
      }
      const scanned = scanTypeScriptSource(path, readFileSync(path, 'utf8'), { rootDir, checkStrictSyntax: true });
      errors.push(...scanned.errors);
      for (const specifier of scanned.imports) {
        const label = `${relative(directory, path)}: ${specifier}`;
        if (specifier.startsWith('.')) {
          const target = resolve(path, '..', specifier);
          if (!target.startsWith(resolve(directory, 'src') + sep)) {
            errors.push(`${manifest.name} imports outside its source tree (${label})`);
          }
          continue;
        }
        if (specifier.startsWith('node:')) {
          if (!server.has(name)) errors.push(`${manifest.name} has a server dependency (${label})`);
          continue;
        }
        const dependency = packageNameOf(specifier);
        if (!(dependency in (manifest.dependencies ?? {}))) {
          errors.push(`${manifest.name} has an undeclared dependency (${label})`);
        }
        checkPublicEntry(specifier, `${manifest.name} (${label})`, workspacePackages, errors);
      }
    }
  }

  // Browser surface: web/
  const webDir = resolve(rootDir, 'web');
  if (existsSync(webDir)) {
    const webFiles = filesIn(webDir).filter(
      path => !path.startsWith(resolve(webDir, 'dist') + sep) && /\.[cm]?tsx?$/.test(path) && !path.endsWith('.d.ts'),
    );
    errors.push(
      ...checkSurfaceBoundaries({
        name: 'web',
        directory: webDir,
        files: webFiles,
        allowedStations: ['geography', 'contracts', 'client'],
        allowNodeBuiltins: false,
        workspacePackages,
        rootDir,
      }),
    );
  }

  // Browser surface: plugins/windy/src/
  const windyDir = resolve(rootDir, 'plugins/windy');
  const windySrcDir = resolve(windyDir, 'src');
  if (existsSync(windySrcDir)) {
    const windyManifestPath = resolve(windyDir, 'package.json');
    const windyDeps = existsSync(windyManifestPath)
      ? Object.keys(JSON.parse(readFileSync(windyManifestPath, 'utf8')).dependencies ?? {})
      : [];
    const windyFiles = filesIn(windySrcDir).filter(
      path => (/\.[cm]?tsx?$/.test(path) || path.endsWith('.svelte')) && !path.endsWith('.d.ts'),
    );
    errors.push(
      ...checkSurfaceBoundaries({
        name: 'plugins/windy',
        directory: windySrcDir,
        files: windyFiles,
        allowedStations: ['geography', 'contracts', 'client'],
        allowNodeBuiltins: false,
        allowedExternals: [...windyDeps, 'svelte', /^@windy\//],
        workspacePackages,
        rootDir,
      }),
    );
  }

  // Server Worker surface: deploy/worker/
  const workerDir = resolve(rootDir, 'deploy/worker');
  if (existsSync(workerDir)) {
    const workerTestDir = resolve(workerDir, 'test') + sep;
    const workerFiles = filesIn(workerDir).filter(
      path => !path.startsWith(workerTestDir) && /\.[cm]?tsx?$/.test(path) && !path.endsWith('.d.ts'),
    );
    errors.push(
      ...checkSurfaceBoundaries({
        name: 'deploy/worker',
        directory: workerDir,
        files: workerFiles,
        allowedStations: ['geography', 'contracts', 'providers'],
        allowNodeBuiltins: false,
        workspacePackages,
        rootDir,
      }),
    );
  }

  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const errors = checkWorkspaceBoundaries();
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exit(1);
  }
  console.log(`Boundaries passed (${packages.length} packages + web, plugins/windy, deploy/worker).`);
}
