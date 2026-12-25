import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const rootDir = process.cwd();
const args = process.argv.slice(2);

function getArgValue(flag) {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

const pkgPath = path.join(rootDir, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
const version = getArgValue('--version') || pkg.version;
const outFile = path.resolve(
  rootDir,
  getArgValue('--out') || `${pkg.name}-${version}.vsix`,
);

const distExt = path.join(rootDir, 'dist', 'extension.js');
const distWebview = path.join(rootDir, 'dist', 'webview', 'index.html');
if (!fs.existsSync(distExt) || !fs.existsSync(distWebview)) {
  console.error(
    'Build artifacts missing in dist/. Run `pnpm run build` before packaging.',
  );
  process.exit(1);
}

const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'velocode-vsix-'));

function copyFiltered(src, dest) {
  fs.cpSync(src, dest, {
    recursive: true,
    filter: (source) => !source.endsWith('.map'),
  });
}

function resolveLockedDependencies(deps = {}) {
  const resolved = {};
  for (const [name, spec] of Object.entries(deps)) {
    const depPkgPath = path.join(rootDir, 'node_modules', name, 'package.json');
    if (fs.existsSync(depPkgPath)) {
      const depPkg = JSON.parse(fs.readFileSync(depPkgPath, 'utf8'));
      resolved[name] = depPkg.version || spec;
    } else {
      resolved[name] = spec;
    }
  }
  return resolved;
}

try {
  // Build a clean manifest with exact installed versions (matching pnpm-lock.yaml)
  // so npm/vsce can produce a lean, flat production node_modules without webview or dev deps.
  const stagePkg = {
    ...pkg,
    version,
    dependencies: resolveLockedDependencies(pkg.dependencies),
    scripts: undefined,
    devDependencies: undefined,
  };
  fs.writeFileSync(
    path.join(stageDir, 'package.json'),
    `${JSON.stringify(stagePkg, null, 2)}\n`,
    'utf8',
  );

  for (const docFile of ['README.md', 'CHANGELOG.md', 'LICENSE', 'LICENSE.md']) {
    const srcDoc = path.join(rootDir, docFile);
    if (fs.existsSync(srcDoc)) {
      fs.copyFileSync(srcDoc, path.join(stageDir, docFile));
    }
  }

  copyFiltered(path.join(rootDir, 'dist'), path.join(stageDir, 'dist'));
  copyFiltered(path.join(rootDir, 'media'), path.join(stageDir, 'media'));

  // Install flat production dependencies for extension runtime
  console.log(`[package-vsix] Installing production dependencies into ${stageDir}...`);
  execFileSync(
    'npm',
    ['install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts'],
    {
      cwd: stageDir,
      stdio: 'inherit',
    },
  );

  // Minimal .vscodeignore in clean staging dir (vsce collects prod deps via npm list)
  fs.writeFileSync(
    path.join(stageDir, '.vscodeignore'),
    ['package-lock.json', '**/*.map', 'node_modules/.bin/**'].join('\n') + '\n',
    'utf8',
  );

  console.log(`[package-vsix] Packaging ${outFile}...`);
  execFileSync(
    'pnpm',
    ['dlx', '@vscode/vsce', 'package', '--out', outFile],
    {
      cwd: stageDir,
      stdio: ['pipe', 'inherit', 'inherit'],
      input: 'y\n',
    },
  );

  const stat = fs.statSync(outFile);
  const sizeMb = (stat.size / (1024 * 1024)).toFixed(2);
  console.log(`[package-vsix] Created ${outFile} (${sizeMb} MB)`);
} finally {
  fs.rmSync(stageDir, { recursive: true, force: true });
}
