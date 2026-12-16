#!/usr/bin/env node
// iv-sonar: generate sonar-project.properties + .github/workflows/sonar.yml for a repo.
//
//   npx --yes github:Toptaab/iv-sonarqube init [--dry-run] [--force] [--key iv-x] [--name "X"]
//                                              [--pm npm|pnpm|yarn] [--node 22] [--dir path]
//
// Zero dependencies. Detects NestJS / Next.js / monorepo (apps/*, packages/*), package manager,
// Node version, Prisma, test runner (jest/vitest) and test:cov script.
'use strict';

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

// ---- versions pinned in the generated workflow (keep in sync with README) ----
const V = {
  checkout: 'actions/checkout@v7',
  setupNode: 'actions/setup-node@v7.2.0',
  pnpmSetup: 'pnpm/action-setup@v6.1.1',
  scan: 'SonarSource/sonarqube-scan-action@v8.5.1',
};

// ---------------- args ----------------
function parseArgs(argv) {
  const o = { cmd: null, dryRun: false, force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined) die(`missing value for ${a}`);
      return v;
    };
    if (a === '--dry-run' || a === '-n') o.dryRun = true;
    else if (a === '--force' || a === '-f') o.force = true;
    else if (a === '--key') o.key = val();
    else if (a === '--name') o.name = val();
    else if (a === '--pm') o.pm = val();
    else if (a === '--node') o.node = val();
    else if (a === '--dir') o.dir = val();
    else if (a === '--month') o.month = val();
    else if (a === '--project' || a === '-p') (o.project = o.project || []).push(val());
    else if (a === '--out') o.out = val();
    else if (a === '--url') o.url = val();
    else if (a === '--author') o.author = val();
    else if (a === '--pdf') o.pdf = true;
    else if (a === '--list') o.list = true;
    else if (a === '-h' || a === '--help') o.cmd = 'help';
    else if (!o.cmd) o.cmd = a;
    else die(`unknown argument: ${a}`);
  }
  return o;
}

function die(msg) {
  console.error(`iv-sonar: ${msg}`);
  process.exit(1);
}

const HELP = `iv-sonar report -- monthly executive report (Thai) from the SonarQube API
  needs the SSM port-forward to :9000 and SONAR_REPORT_TOKEN in ./.env
  --month YYYY-MM   report month (default: this month)
  --project <key>   only these projects (key or name; repeat or comma-separate)
  --list            print project keys and names, then exit
  --out <dir>       output folder (default: ./reports)
  --url <url>       SonarQube URL (default: SONAR_URL or http://localhost:9000)
  --author <text>   "Prepared by" line (default: ฝ่ายพัฒนาระบบ)
  --pdf             also convert to PDF (needs LibreOffice)

iv-sonar init  -- generate SonarQube files for the repo in the current directory

  --dry-run, -n     print what would be written, change nothing
  --force, -f       overwrite existing sonar-project.properties / sonar.yml
  --key <key>       sonar.projectKey        (default: iv-<repo-name>)
  --name <name>     sonar.projectName       (default: repo name)
  --pm <pm>         npm | pnpm | yarn       (default: detected)
  --node <ver>      Node version            (default: detected, else 22)
  --dir <path>      repo root               (default: current directory)
`;

// ---------------- helpers ----------------
const exists = (root, p) => fs.existsSync(path.join(root, p));
const isDir = (root, p) => exists(root, p) && fs.statSync(path.join(root, p)).isDirectory();
const read = (root, p) => (exists(root, p) ? fs.readFileSync(path.join(root, p), 'utf8') : '');
const readJson = (root, p) => {
  try {
    return JSON.parse(read(root, p) || 'null');
  } catch {
    return null;
  }
};
const posix = (p) => p.split(path.sep).join('/');
const join = (...p) => posix(path.posix.join(...p.filter((x) => x && x !== '.'))) || '.';

function repoName(root) {
  try {
    const url = execSync('git config --get remote.origin.url', { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
    const m = url.match(/([^/:]+?)(\.git)?$/);
    if (m) return m[1];
  } catch {
    /* not a git repo / no remote */
  }
  return path.basename(root);
}

function slug(s) {
  return s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
}

// ---------------- detection ----------------
function detectPm(root) {
  const found = [];
  if (exists(root, 'pnpm-lock.yaml')) found.push('pnpm');
  if (exists(root, 'yarn.lock')) found.push('yarn');
  if (exists(root, 'package-lock.json')) found.push('npm');
  const pkg = readJson(root, 'package.json') || {};
  const declared = (pkg.packageManager || '').split('@')[0];
  const notes = [];
  if (found.length <= 1) return { pm: declared || found[0] || 'npm', notes };
  // Several lockfiles: trust what the Dockerfile / packageManager actually uses.
  const docker = read(root, 'Dockerfile');
  let pm = declared && found.includes(declared) ? declared : null;
  if (!pm && /\bnpm (ci|install)\b/.test(docker)) pm = 'npm';
  if (!pm && /\bpnpm (i|install)\b/.test(docker)) pm = 'pnpm';
  if (!pm && /\byarn( install)?\b/.test(docker)) pm = 'yarn';
  pm = pm || found[0];
  notes.push(`several lockfiles (${found.join(', ')}); using ${pm}${docker ? ' (from Dockerfile)' : ''}. Override with --pm.`);
  return { pm, notes };
}

function detectNode(root) {
  for (const f of ['.nvmrc', '.node-version']) {
    if (exists(root, f)) return { file: f };
  }
  const pkg = readJson(root, 'package.json') || {};
  const eng = pkg.engines && pkg.engines.node;
  if (eng) {
    const m = eng.match(/(\d+(\.\d+){0,2})/);
    if (m) return { version: m[1], from: 'package.json engines' };
  }
  const wfDir = path.join(root, '.github', 'workflows');
  if (fs.existsSync(wfDir)) {
    for (const f of fs.readdirSync(wfDir)) {
      if (f === 'sonar.yml') continue;
      const m = fs.readFileSync(path.join(wfDir, f), 'utf8').match(/node-version:\s*['"]?([\d.x]+)['"]?/);
      if (m) return { version: m[1], from: `.github/workflows/${f}` };
    }
  }
  const m = read(root, 'Dockerfile').match(/FROM\s+node:(\d+(\.\d+){0,2})/i);
  if (m) return { version: m[1], from: 'Dockerfile' };
  return { version: '22', from: 'default' };
}

function allDeps(pkg) {
  return { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
}

// One analysed unit: the root app or apps/<x>, packages/<x> in a monorepo.
function detectApp(root, dir) {
  const pkg = readJson(root, join(dir, 'package.json')) || {};
  const deps = allDeps(pkg);
  const scripts = pkg.scripts || {};
  const kind = deps['@nestjs/core'] ? 'nest' : deps.next ? 'next' : 'node';
  const runner = deps.vitest || /vitest/.test(scripts.test || '') ? 'vitest' : deps.jest || /jest/.test(scripts.test || '') ? 'jest' : null;

  // source dirs
  let sources;
  if (isDir(root, join(dir, 'src'))) sources = [join(dir, 'src')];
  else {
    const cands = kind === 'next'
      ? ['app', 'pages', 'components', 'lib', 'hooks', 'utils', 'services', 'store', 'context', 'features']
      : ['lib', 'app', 'server'];
    sources = cands.filter((c) => isDir(root, join(dir, c))).map((c) => join(dir, c));
  }
  if (sources.length === 0) sources = [dir === '.' ? '.' : dir];
  const tests = [...sources];
  for (const t of ['test', 'tests', '__tests__', 'e2e']) if (isDir(root, join(dir, t))) tests.push(join(dir, t));

  // where lcov lands
  let covDir = join(dir, 'coverage');
  if (runner === 'jest') {
    let jestCfg = pkg.jest;
    if (!jestCfg) jestCfg = readJson(root, join(dir, 'jest.config.json'));
    const jsCfg = ['jest.config.ts', 'jest.config.js', 'jest.config.cjs', 'jest.config.mjs'].map((f) => read(root, join(dir, f))).join('\n');
    const rootDir = (jestCfg && jestCfg.rootDir) || (jsCfg.match(/rootDir:\s*['"]([^'"]+)['"]/) || [])[1] || '.';
    const cd = (jestCfg && jestCfg.coverageDirectory) || (jsCfg.match(/coverageDirectory:\s*['"]([^'"]+)['"]/) || [])[1];
    if (cd) covDir = join(dir, path.posix.normalize(path.posix.join(rootDir.replace('<rootDir>', '.'), cd.replace('<rootDir>', '.'))));
  }
  if (runner === 'vitest') {
    const vcfg = ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.js', 'vite.config.ts', 'vite.config.mts']
      .map((f) => read(root, join(dir, f)))
      .join('\n');
    const m = vcfg.match(/reportsDirectory:\s*['"]([^'"]+)['"]/);
    if (m) covDir = join(dir, path.posix.normalize(m[1]));
  }

  return {
    dir,
    name: pkg.name || dir,
    kind,
    runner,
    hasTestCov: Boolean(scripts['test:cov']),
    vitestVersion: (deps.vitest || '').replace(/^[^\d]*/, '') || null,
    vitestProvider: deps['@vitest/coverage-v8'] ? 'v8' : deps['@vitest/coverage-istanbul'] ? 'istanbul' : null,
    hasTest: Boolean(scripts.test) && !/no test specified/.test(scripts.test || ''),
    prisma: Boolean(deps.prisma || deps['@prisma/client']) || exists(root, join(dir, 'prisma/schema.prisma')),
    sources,
    tests,
    lcov: join(covDir, 'lcov.info'),
  };
}

function detectApps(root) {
  const apps = [];
  for (const parent of ['apps', 'packages']) {
    if (!isDir(root, parent)) continue;
    for (const d of fs.readdirSync(path.join(root, parent)).sort()) {
      const rel = join(parent, d);
      if (exists(root, join(rel, 'package.json'))) apps.push(detectApp(root, rel));
    }
  }
  if (apps.length) return { mono: true, apps };
  return { mono: false, apps: [detectApp(root, '.')] };
}

// ---------------- generators ----------------
const TEST_GLOBS = ['**/*.spec.ts', '**/*.spec.tsx', '**/*.test.ts', '**/*.test.tsx', '**/*.e2e-spec.ts', '**/*.spec.js', '**/*.test.js'];

function properties(ctx) {
  const { key, name, apps } = ctx;
  const kinds = new Set(apps.map((a) => a.kind));
  const uniq = (xs) => [...new Set(xs)];
  const sources = uniq(apps.flatMap((a) => a.sources));
  const tests = uniq(apps.flatMap((a) => a.tests));
  const lcov = apps.filter((a) => a.runner).map((a) => a.lcov);

  const excl = ['**/node_modules/**', '**/dist/**', '**/build/**', '**/coverage/**', '**/*.d.ts', '**/__mocks__/**'];
  // test helpers living inside source dirs (vitest setup, msw handlers) are not product code
  for (const src of sources) {
    for (const helper of ['test', 'tests', 'mocks', '__tests__']) {
      if (isDir(ctx.root, join(src, helper))) excl.push(`${join(src, helper)}/**`);
    }
  }
  if (kinds.has('next')) excl.push('**/.next/**', '**/out/**', '**/public/**');
  if (apps.some((a) => a.prisma)) excl.push('**/prisma/migrations/**', '**/generated/**');

  const covExcl = ['**/*.config.{ts,js,mjs,cjs}'];
  if (kinds.has('nest')) covExcl.push('**/*.module.ts', '**/main.ts', '**/*.dto.ts', '**/*.entity.ts', '**/*.interface.ts', '**/*.enum.ts', '**/*.constants.ts');
  if (kinds.has('next')) covExcl.push('**/layout.tsx', '**/loading.tsx', '**/error.tsx', '**/not-found.tsx', '**/next.config.*', '**/middleware.ts', '**/*.stories.tsx');
  covExcl.push('**/types/**');

  return `# Generated by iv-sonar (github.com/Toptaab/iv-sonarqube). Review paths, then commit.
# The project is auto-created on the first scan when SONAR_TOKEN is a Global Analysis Token.
sonar.projectKey=${key}
sonar.projectName=${name}
sonar.sourceEncoding=UTF-8

sonar.sources=${sources.join(',')}
sonar.tests=${tests.join(',')}
sonar.test.inclusions=${TEST_GLOBS.join(',')}

# Test files are excluded from sources too: a file indexed as both source and test fails the scan.
sonar.exclusions=${[...excl, ...TEST_GLOBS].join(',')}

# Written by the test step of .github/workflows/sonar.yml
sonar.javascript.lcov.reportPaths=${lcov.length ? lcov.join(',') : 'coverage/lcov.info'}

# Wiring/declarations with no logic worth unit testing
sonar.coverage.exclusions=${covExcl.join(',')}
${apps.filter((a) => exists(ctx.root, join(a.dir, 'tsconfig.json'))).length
    ? `\nsonar.typescript.tsconfigPaths=${apps.filter((a) => exists(ctx.root, join(a.dir, 'tsconfig.json'))).map((a) => join(a.dir, 'tsconfig.json')).join(',')}\n`
    : ''}`;
}

function testCommand(pm, app) {
  const run = pm === 'npm' ? 'npm run' : pm;
  const cd = app.dir === '.' ? '' : `cd ${app.dir} && `;
  const sep = pm === 'npm' ? ' --' : ''; // pnpm/yarn forward args without "--"
  if (app.runner === 'jest') {
    const script = app.hasTestCov ? 'test:cov' : 'test';
    const extra = app.hasTestCov ? '' : ' --coverage';
    return `${cd}${run} ${script}${sep} --silent${extra} --coverageReporters=lcov --coverageReporters=text-summary`;
  }
  if (app.runner === 'vitest') {
    const script = app.hasTestCov ? 'test:cov' : 'test';
    const include = app.sources.map((d) => `'--coverage.include=${app.dir === '.' ? d : path.posix.relative(app.dir, d)}/**'`).join(' ');
    return `${cd}${run} ${script}${sep} --run --coverage --coverage.reportOnFailure --coverage.reporter=lcov --coverage.reporter=text-summary ${include}`;
  }
  if (app.hasTestCov) return `${cd}${run} test:cov`;
  return null;
}

function workflow(ctx) {
  const { pm, node, apps } = ctx;
  const nodeLine = node.file ? `node-version-file: ${node.file}` : `node-version: '${node.version}'`;
  const install = { npm: 'npm ci', pnpm: 'pnpm install --frozen-lockfile', yarn: ctx.yarnBerry ? 'yarn install --immutable' : 'yarn install --frozen-lockfile' }[pm];
  const pkg = readJson(ctx.root, 'package.json') || {};
  const pnpmVersion = (pkg.packageManager || '').startsWith('pnpm@') ? null : '10';

  const pre = [];
  if (pm === 'pnpm') {
    pre.push(`      - uses: ${V.pnpmSetup}${pnpmVersion ? `\n        with:\n          version: ${pnpmVersion} # no "packageManager" in package.json; adjust if needed` : ''}`);
  }
  // yarn is not on the self-hosted runner and setup-node's yarn cache needs it, so: node first, then yarn.
  // Corepack is not relied on for yarn classic (Node >= 25 no longer bundles it).
  const post = [];
  if (pm === 'yarn') {
    post.push(ctx.yarnBerry
      ? `      - name: Install Yarn (berry via Corepack)\n        run: npm install -g corepack && corepack enable`
      : `      - name: Install Yarn (classic)\n        run: npm install -g yarn@1`);
  }
  const cacheLine = pm === 'yarn' ? '' : `\n          cache: ${pm}`;
  const add = { npm: 'npm install --no-save', pnpm: 'pnpm add -D', yarn: ctx.yarnBerry ? 'yarn add -D' : 'yarn add -D --ignore-scripts' }[pm];

  const steps = [];
  const prismaApps = apps.filter((a) => a.prisma);
  for (const a of prismaApps) {
    steps.push(`      - name: Generate Prisma Client${apps.length > 1 ? ` (${a.dir})` : ''}
        run: ${a.dir === '.' ? '' : `cd ${a.dir} && `}npx prisma generate`);
  }
  for (const a of apps.filter((x) => x.runner === 'vitest' && !x.vitestProvider)) {
    const ver = a.vitestVersion ? `@${a.vitestVersion}` : '';
    steps.push(`      # @vitest/coverage-v8 is not in package.json; installed here so --coverage works.
      # Better: add it to devDependencies in the repo, then delete this step.
      - name: Add Vitest coverage provider${apps.length > 1 ? ` (${a.dir})` : ''}
        run: ${a.dir === '.' ? '' : `cd ${a.dir} && `}${add} @vitest/coverage-v8${ver}`);
  }
  const testable = apps.map((a) => [a, testCommand(pm, a)]).filter(([, c]) => c);
  for (const [a, cmd] of testable) {
    steps.push(`      # Must run BEFORE the scan: Sonar only reads ${a.lcov}, it does not run tests.
      - name: Tests with coverage${apps.length > 1 ? ` (${a.dir})` : ''}
        run: ${cmd}
        continue-on-error: true # failing tests still produce coverage; the scan still runs`);
  }
  if (!testable.length) steps.push('      # No test runner detected: coverage will be 0%. Add a test step that writes coverage/lcov.info.');

  return `# Generated by iv-sonar (github.com/Toptaab/iv-sonarqube).
# SonarQube analysis on the self-hosted runner (label: sonar). Standalone: does not touch other workflows.
# Non-blocking for now (continue-on-error).
#
# Secrets: SONAR_TOKEN    (Global Analysis Token)
#          SONAR_HOST_URL (http://localhost:9000 when the runner runs on the SonarQube host)
#
# SonarQube Community Build keeps ONE branch per project, so only main is scanned.
# SECURITY: never use a self-hosted runner on a PUBLIC repo.

name: Sonar
run-name: "Sonar · \${{ github.ref_name }} · \${{ github.event.pull_request.title || github.event.head_commit.message || format('manual run by {0}', github.actor) }}"

on:
  push:
    branches: [main]
  workflow_dispatch:

concurrency:
  group: sonar-\${{ github.ref }}
  cancel-in-progress: true

permissions:
  contents: read

jobs:
  sonar:
    if: github.ref == 'refs/heads/main'
    runs-on: [self-hosted, sonar]
    timeout-minutes: 30
    continue-on-error: true # remove once the team trusts the quality gate${prismaApps.length ? `
    env:
      # Prisma reads DATABASE_URL while loading prisma.config.ts / schema, even in
      # install scripts (postinstall: prisma generate). Nothing connects to it here.
      DATABASE_URL: postgresql://dummy:dummy@localhost:5432/dummy_db` : ''}
    steps:
      - uses: ${V.checkout}
        with:
          fetch-depth: 0 # full history for blame + new-code detection

${pre.length ? pre.join('\n\n') + '\n\n' : ''}      - uses: ${V.setupNode}
        with:
          ${nodeLine}${cacheLine}

${post.length ? post.join('\n\n') + '\n\n' : ''}      - name: Install
        run: ${install}

${steps.join('\n\n')}

      # Version shown in SonarQube > Activity (from package.json); commit sha is attached to the analysis too.
      - name: Analysis metadata
        id: meta
        run: echo "version=$(node -p "require('./package.json').version || '0.0.0'")" >> "$GITHUB_OUTPUT"

      - name: SonarQube scan
        uses: ${V.scan}
        env:
          SONAR_TOKEN: \${{ secrets.SONAR_TOKEN }}
          SONAR_HOST_URL: \${{ secrets.SONAR_HOST_URL }}
        with:
          args: >
            -Dsonar.projectVersion=\${{ steps.meta.outputs.version }}
            -Dsonar.analysis.sha=\${{ github.sha }}
            -Dsonar.analysis.runUrl=\${{ github.server_url }}/\${{ github.repository }}/actions/runs/\${{ github.run_id }}
        # To make the quality gate fail this job later, add to args (then drop continue-on-error above):
        #     -Dsonar.qualitygate.wait=true
`;
}

// ---------------- main ----------------
function init(opts) {
  const root = path.resolve(opts.dir || process.cwd());
  if (!exists(root, 'package.json')) die(`no package.json in ${root} (run at the repo root, or pass --dir)`);

  const repo = repoName(root);
  const { pm: detectedPm, notes } = detectPm(root);
  const pm = opts.pm || detectedPm;
  if (!['npm', 'pnpm', 'yarn'].includes(pm)) die(`--pm must be npm, pnpm or yarn (got ${pm})`);
  const node = opts.node ? { version: opts.node, from: '--node' } : detectNode(root);
  const { mono, apps } = detectApps(root);

  const ctx = {
    root,
    pm,
    node,
    apps,
    yarnBerry: exists(root, '.yarnrc.yml'),
    key: opts.key || `iv-${slug(repo)}`,
    name: opts.name || repo,
  };

  const files = [
    ['sonar-project.properties', properties(ctx)],
    [posix(path.join('.github', 'workflows', 'sonar.yml')), workflow(ctx)],
  ];

  console.log(`iv-sonar init: ${root}${opts.dryRun ? '  (dry run)' : ''}\n`);
  console.log(`  repo          ${repo}`);
  console.log(`  projectKey    ${ctx.key}`);
  console.log(`  pkg manager   ${pm}`);
  console.log(`  node          ${node.file ? node.file : `${node.version} (${node.from})`}`);
  console.log(`  layout        ${mono ? `monorepo, ${apps.length} packages` : 'single app'}`);
  for (const a of apps) {
    console.log(`  - ${a.dir.padEnd(18)} ${a.kind}, tests: ${a.runner || 'none'}${a.hasTestCov ? ' (test:cov)' : ''}${a.prisma ? ', prisma' : ''} -> ${a.lcov}`);
  }
  const warn = [...notes];
  for (const a of apps) {
    if (!a.runner) warn.push(`${a.dir}: no jest/vitest found, no coverage for this package.`);
    if (a.runner === 'vitest' && !a.vitestProvider) warn.push(`${a.dir}: @vitest/coverage-v8 missing; workflow installs it on the fly. Better: add it as a devDependency (same version as vitest).`);
  }
  if (mono) warn.push('monorepo: check that one root install covers every package (workspaces) and that each test command works from its folder.');
  if (warn.length) console.log('\n  warnings:\n' + warn.map((w) => `  ! ${w}`).join('\n'));
  console.log('');

  let wrote = 0;
  for (const [rel, content] of files) {
    const abs = path.join(root, rel);
    const there = fs.existsSync(abs);
    if (opts.dryRun) {
      console.log(`----- ${rel}${there ? (opts.force ? '  (would OVERWRITE)' : '  (exists: would SKIP, use --force)') : ''} -----`);
      console.log(content);
      continue;
    }
    if (there && !opts.force) {
      console.log(`  skip   ${rel} (exists; use --force to overwrite)`);
      continue;
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    console.log(`  ${there ? 'over' : 'write'}  ${rel}`);
    wrote++;
  }

  console.log(`
Next steps (docs/ADD-REPO.md in github.com/Toptaab/iv-sonarqube):
  1. Review the files above (paths, node version, test command), commit on a branch, merge to main.
  2. EC2 (sudo -i):  cd /opt/iv-sonarqube && git pull && bash scripts/add-runner.sh <owner>/${repo} <TOKEN>
     token: repo > Settings > Actions > Runners > New self-hosted runner (value after --token)
  3. Repo secrets:  SONAR_TOKEN = Global Analysis Token,  SONAR_HOST_URL = http://localhost:9000
  4. After merge: Actions > Sonar shows "EXECUTION SUCCESS", then SonarQube > Projects > ${ctx.key}
  Repo must be PRIVATE (self-hosted runner).`);
  if (!opts.dryRun && wrote === 0) process.exitCode = 0;
}

const opts = parseArgs(process.argv.slice(2));
if (!opts.cmd || opts.cmd === 'help') {
  console.log(HELP);
} else if (opts.cmd === 'init') {
  init(opts);
} else if (opts.cmd === 'report') {
  require('../lib/report')
    .report(opts)
    .catch((e) => die(e.message));
} else {
  die(`unknown command "${opts.cmd}" (try: init --dry-run, report)`);
}
