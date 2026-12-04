import fs from 'node:fs/promises';
import { join } from 'node:path';

import { format } from 'oxfmt';
import ts from 'typescript';

interface Upstream {
  vscode: { version: string; commit: string };
  'vscode-eslint': string;
}

function patch(code: string, pattern: RegExp, replacement: string): string {
  const flags = pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g';
  const matches = [...code.matchAll(new RegExp(pattern.source, flags))];
  if (matches.length === 0) throw new Error(`Patch failed: no match found for ${pattern}`);
  if (matches.length > 1) throw new Error(`Patch failed: expected 1 match for ${pattern}, found ${matches.length}`);
  return code.replace(pattern, replacement);
}

function scanImports(fileName: string, code: string): Set<string> {
  const sourceFile = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const imports = new Set<string>();

  function visit(node: ts.Node) {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      imports.add(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const isDynamicImport = expr.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(expr) && expr.text === 'require';
      const isMetaResolve =
        ts.isPropertyAccessExpression(expr) && expr.name.text === 'resolve' && ts.isMetaProperty(expr.expression);
      const firstArg = node.arguments[0];
      if ((isDynamicImport || isRequire || isMetaResolve) && firstArg && ts.isStringLiteral(firstArg)) {
        imports.add(firstArg.text);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return imports;
}

if (process.argv.includes('--update')) {
  console.log('Checking upstream versions...');

  const [vscodeRes, eslintRes] = await Promise.all([
    fetch('https://update.code.visualstudio.com/api/update/linux-x64/stable/latest'),
    fetch('https://marketplace.visualstudio.com/_apis/public/gallery/vscode/dbaeumer/vscode-eslint/latest'),
  ]);

  if (!vscodeRes.ok) throw new Error(`Failed to fetch VS Code: ${vscodeRes.status} ${vscodeRes.statusText}`);
  if (!eslintRes.ok) throw new Error(`Failed to fetch ESLint: ${eslintRes.status} ${eslintRes.statusText}`);

  const vscodeData = (await vscodeRes.json()) as { version: string; productVersion: string };
  const eslintData = (await eslintRes.json()) as {
    versions: { version: string; properties: { key: string; value: string }[] }[];
  };
  const latestESLint = eslintData.versions.find(
    (v) => !v.properties?.some((p) => p.key === 'Microsoft.VisualStudio.Code.PreRelease' && p.value === 'true'),
  )?.version;
  if (!latestESLint) throw new Error('No stable ESLint version found');

  const upstream = JSON.parse(await fs.readFile('./upstream.json', 'utf8')) as Upstream;
  const vscodeUpdated =
    upstream.vscode.version !== vscodeData.productVersion || upstream.vscode.commit !== vscodeData.version;
  const eslintUpdated = upstream['vscode-eslint'] !== latestESLint;

  console.log(
    `VS Code: ${upstream.vscode.version} (${upstream.vscode.commit.slice(0, 7)})${vscodeUpdated ? ` -> ${vscodeData.productVersion} (${vscodeData.version.slice(0, 7)})` : ' (up to date)'}`,
  );
  console.log(`VS Code ESLint: ${upstream['vscode-eslint']}${eslintUpdated ? ` -> ${latestESLint}` : ' (up to date)'}`);

  if (!vscodeUpdated && !eslintUpdated) {
    console.log('No updates needed');
    process.exit(0);
  }

  upstream.vscode = { version: vscodeData.productVersion, commit: vscodeData.version };
  upstream['vscode-eslint'] = latestESLint;

  const { code, errors } = await format('./upstream.json', JSON.stringify(upstream, null, 2));
  if (errors.length !== 0)
    throw new Error(`Failed to format upstream.json: ${errors.map((e) => e.message).join(', ')}`);

  await fs.writeFile('./upstream.json', code);
  console.log('Updated upstream.json with latest versions');
}

const upstream = JSON.parse(await fs.readFile('./upstream.json', 'utf8')) as Upstream;

await fs.rm('dist', { recursive: true, force: true });
await fs.mkdir('dist', { recursive: true });

console.log(
  `Downloading VS Code language servers (${upstream.vscode.version}, ${upstream.vscode.commit.slice(0, 7)})...`,
);
for (const lang of ['css', 'html', 'json']) {
  const file = `${lang}ServerMain.js`;
  const url = `https://main.vscode-cdn.net/stable/${upstream.vscode.commit}/extensions/${lang}-language-features/server/dist/node/${file}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to download ${file}: ${res.status} ${res.statusText}`);
  await fs.writeFile(join('dist', file), await res.bytes());
}

console.log(`Downloading VS Code ESLint language server (${upstream['vscode-eslint']})...`);
{
  const eslintUrl = `https://dbaeumer.vscode-unpkg.net/dbaeumer/vscode-eslint/${upstream['vscode-eslint']}/extension/server/out/eslintServer.js`;
  const eslintRes = await fetch(eslintUrl);
  if (!eslintRes.ok) throw new Error(`Failed to download ESLint: ${eslintRes.status} ${eslintRes.statusText}`);
  await fs.writeFile(join('dist', 'eslintServer.cjs'), await eslintRes.bytes());
}

console.log('Patching VS Code HTML language server...');
{
  const htmlPath = join('dist', 'htmlServerMain.js');
  let code = await fs.readFile(htmlPath, 'utf8');

  code = `import { fileURLToPath as ___fileURLToPath } from 'node:url';\nimport { dirname as ___dirname } from 'node:path';\n${code}`;

  // Null from workspace/configuration bypasses the ={} default and crashes getSetting on validProperties.
  code = patch(code, /constructor\((\w+)=\{\}\)\{this\.conf=\1\}/, 'constructor($1={}){this.conf=$1??{}}');

  // Replace hardcoded TypeScript lib path with runtime resolution via import.meta.resolve
  code = patch(
    code,
    /\w+\(\w+,"\.\.\/\.\.\/node_modules\/typescript\/lib"\)/,
    '___dirname(___fileURLToPath(import.meta.resolve("typescript/lib/lib.d.ts")))',
  );

  // Update TypeScript lib target to ESNext
  code = patch(code, /lib:\["lib\.es2020\.full\.d\.ts"\]/, 'lib:["lib.esnext.full.d.ts"]');

  // Replace VS Code's virtual libs URI with file URI
  code = patch(
    code,
    /`\$\{\w+\}:\/\/\$\{\w+\}\/libs\/`/,
    'new URL(".", import.meta.resolve("typescript/lib/lib.d.ts")).href',
  );

  // Fix crash on missing implicitProjectConfig in js/ts settings
  code = patch(
    code,
    /\?\.\["js\/ts"\]\?\.implicitProjectConfig\.strictNullChecks/,
    '?.["js/ts"]?.implicitProjectConfig?.strictNullChecks',
  );

  await fs.writeFile(htmlPath, code);
}

console.log('Patching VS Code CSS language server...');
{
  const cssPath = join('dist', 'cssServerMain.js');
  let code = await fs.readFile(cssPath, 'utf8');

  // Null from workspace/configuration bypasses the ={} default and crashes getSetting on validProperties.
  code = patch(code, /constructor\((\w+)=\{\}\)\{this\.conf=\1\}/, 'constructor($1={}){this.conf=$1??{}}');

  await fs.writeFile(cssPath, code);
}

console.log('Checking imports in extracted files...');
{
  for await (const file of fs.glob('**/*.{js,cjs}', { cwd: 'dist' })) {
    const filePath = join('dist', file);
    const imports = scanImports(file, await fs.readFile(filePath, 'utf8'));

    for (const imp of imports) {
      try {
        import.meta.resolve(imp);
      } catch {
        throw new Error(`Cannot resolve import '${imp}' in ${file}`);
      }
    }
  }
}
