import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';

const generated = new Set(['.git', '.hvigor', '.test', 'oh_modules', 'node_modules', '.runtime-correction', '.runtime-corrector']);
const run = promisify(execFile);
const suiteRoot = /(?:^|\/)src\/test(?=\/|$)/u;
const exactCommit = /^[a-f0-9]{40}$/u;

function testRoots(list) {
  return [...new Set(list.split('\0').flatMap(file => {
    const match = suiteRoot.exec(file);
    return match ? [file.slice(0, match.index + match[0].length)] : [];
  }))];
}

async function archiveTree({ revision, destination, paths, gitOptions }) {
  const archive = `${destination}.tar`;
  try {
    await run('git', ['--literal-pathspecs', 'archive', '--format=tar', `--output=${archive}`, revision,
      ...(paths ? ['--', ...paths] : [])], gitOptions);
    await run('tar', ['-xf', archive, '-C', destination], { ...gitOptions, cwd: destination });
  } finally { await fs.rm(archive, { force: true }); }
}

// Edit exact registrations only in a disposable task-start public test tree.
export async function installRegressionCaseExclusions(workspace, exclusions) {
  const seen=new Set(),changed=[];
  for(const item of exclusions) {
    const [module,suite,...rest]=String(item.id).split('::'),title=rest.join('::');
    const relative=String(item.path).replaceAll('\\','/');
    if(!module||!suite||!title||seen.has(item.id)||!relative.startsWith(module+'/src/test/')
      ||relative.split('/').some(x=>x==='..'||x==='.')||path.isAbsolute(relative))throw new Error('Invalid public exclusion identity.');
    seen.add(item.id);const file=path.join(workspace,relative),source=await fs.readFile(file,'utf8');
    const suites=[...source.matchAll(/\bdescribe\(\s*(['"])([^\\\r\n]*?)\1\s*,/gu)];
    if(!suites.some(m=>m[2]===suite))throw new Error('Public exclusion suite not found.');
    const matches=[...source.matchAll(/^[ \t]*(?:it|test)\(\s*(['"])([^\\\r\n]*?)\1\s*,/gmu)].filter(m=>m[2]===title);
    if(matches.length!==1)throw new Error('Public exclusion registration is ambiguous or unsupported.');
    const match=matches[0],at=match.index+match[0].search(/\S/u);
    await fs.writeFile(file,source.slice(0,at)+'if (false) '+source.slice(at));
    changed.push({id:item.id,path:relative});
  }
  return changed;
}

// Alter only the disposable generated runner, keeping original test modules
// byte-identical. Hypium's suite/itName filters accept exact titles with spaces.
export async function installRegressionCaseFilter(workspace, { module, suite, itName }) {
  if (!/^[\w.-]+$/u.test(module) || !suite || !itName || /[\r\n,]/u.test(suite + itName))
    throw new Error('Invalid native test selector.');
  // This Hypium release's nested-suite scheduler ignores suite/itName when
  // class is empty, and its CLI class validator disallows spaces. Configure
  // the exported Core service after CLI parsing, before original registration.
  const selector = suite + '#' + itName;
  const hook = [
    "import { hvigor as rcHvigor } from '@ohos/hvigor';",
    "import * as rcFs from 'fs';",
    "import * as rcPath from 'path';",
    'rcHvigor.nodesEvaluated(() => {',
    '  const moduleNode = rcHvigor.getRootNode().getSubNodeByName(' + JSON.stringify(module) + ');',
    "  const generation = moduleNode?.getTaskByName('default@GenerateUnitTestTemplate');",
    "  if (!generation) throw new Error('Native test-template task is unavailable.');",
    '  generation.afterRun(() => {',
    '    const file = rcPath.join(' + JSON.stringify(workspace) + ', ' + JSON.stringify(module) + ", '.test/testability/pages/Index.ets');",
    "    const original = rcFs.readFileSync(file, 'utf8');",
    '    const pattern = /Hypium\\.hypiumTest\\(([^\\n]+),\\s*testsuite\\)/;',
    "    if (!pattern.test(original)) throw new Error('Native test-template filter slot is unavailable.');",
    '    const selected = original.replace(pattern, (_match, args) => "Hypium.hypiumTest(" + args + ", () => { Core.getInstance().getDefaultService(\\\"config\\\").class = " + ' + JSON.stringify(JSON.stringify(selector)) + ' + "; testsuite(); })");',
    '    rcFs.writeFileSync(file, selected.replace("import {Hypium}", "import {Hypium, Core}"));',
    '  });',
    '});',
  ].join('\n');
  await fs.appendFile(path.join(workspace, 'hvigorfile.ts'), '\n' + hook + '\n');
}

// Run the public contract case in a fresh native process: an earlier suite's
// static mocks must not pollute its before/after comparison.
export async function installRegressionContractProbe(workspace, source) {
  if (!Buffer.isBuffer(source) || !source.length || source.length > 128 * 1024)
    throw new Error('Contract probe must be a nonempty ArkTS module below 128 KiB.');
  const root = path.join(workspace, 'entry/src/test');
  await fs.copyFile(path.join(root, 'List.test.ets'), path.join(root, '__rc_original_list.test.ets'), constants.COPYFILE_EXCL);
  await fs.writeFile(path.join(root, '__rc_contract_probe.test.ets'), source, { flag: 'wx' });
  await fs.writeFile(path.join(root, 'List.test.ets'), `import contractProbe from './__rc_contract_probe.test'
export default function testsuite(): void { contractProbe() }
`);
}

// A Stop may already have observed the source tree, including build caches.
// Run the mutating toolchain in a sibling snapshot, outside that observed tree.
export async function prepareRegressionWorkspace(project, { originalTestCommit, preparedDependencies = false, signal } = {}) {
  const source = await fs.realpath(project);
  if (preparedDependencies && !(await fs.stat(path.join(source, 'oh_modules'))).isDirectory())
    throw new Error('Prepared public oh_modules is unavailable.');
  const options = { cwd: source, windowsHide: true, signal, maxBuffer: 8 * 1024 * 1024 };
  let originalRoots = [];
  if (originalTestCommit !== undefined) {
    if (!exactCommit.test(originalTestCommit)) throw new Error('Original tests require the exact baseline commit.');
    const { stdout } = await run('git', ['ls-tree', '-r', '--full-tree', '--name-only', '-z', originalTestCommit], options);
    originalRoots = testRoots(stdout);
    if (!originalRoots.length) throw new Error('The original commit has no public ArkTS unit test directories.');
  }
  const workspace = await fs.mkdtemp(path.join(path.dirname(source), 'rc-regression-'));
  await fs.cp(source, workspace, { recursive: true, dereference: true,
    filter(file) {
      if (file === source) return true;
      const name = path.basename(file);
      return (!generated.has(name) || preparedDependencies && name === 'oh_modules')
        && (!originalTestCommit || !suiteRoot.test(path.relative(source, file).replaceAll('\\', '/')));
    } });
  if (originalTestCommit) await archiveTree({ revision: originalTestCommit, destination: workspace, paths: originalRoots, gitOptions: options });
  await fs.writeFile(workspace + '.json', JSON.stringify({ source, workspace, createdAt: new Date().toISOString(),
    ...(originalTestCommit ? { originalTestCommit, testRoots: originalRoots } : {}),
    purpose: 'Public local tests; toolchain outputs are isolated from the Stop evidence tree.' }, null, 2));
  return workspace;
}

async function suiteDigest(root, roots) {
  const entries = [];
  async function visit(relative) {
    const file = path.join(root, relative), stat = await fs.lstat(file);
    if (stat.isDirectory()) {
      for (const name of (await fs.readdir(file)).sort()) await visit(`${relative}/${name}`);
      return;
    }
    if (!stat.isFile()) throw new Error('Test inputs must be regular files.');
    entries.push([relative, createHash('sha256').update(await fs.readFile(file)).digest('hex')]);
  }
  for (const relative of [...roots].sort()) await visit(relative);
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

// Use the same workspace path, witness tree and dependency snapshot for both
// trials. Generated output from the first run cannot enter the second trial.
export async function compareRegressionWorkspaces(project, { baselineCommit, witnessCommit, cases, preparedDependencies, signal }, trial) {
  if (!exactCommit.test(baselineCommit) || !exactCommit.test(witnessCommit)) throw new Error('The control requires exact commits.');
  const source = await fs.realpath(project);
  const gitOptions = { cwd: source, encoding: 'utf8', windowsHide: true, signal, maxBuffer: 8 * 1024 * 1024 };
  const git = async args => (await run('git', ['--no-optional-locks', ...args], gitOptions)).stdout;
  if ((await git(['rev-parse', '--show-prefix'])).trim()) throw new Error('The control must be registered at the repository root.');
  const tracked = ref => git(['ls-tree', '-r', '--full-tree', '--name-only', '-z', ref]);
  const [originalFiles, witnessFiles, currentFiles] = await Promise.all([tracked(baselineCommit), tracked(witnessCommit),
    git(['ls-files', '--cached', '--others', '--exclude-standard', '-z'])]);
  const originalPaths = new Set(originalFiles.split('\0'));
  if (cases.some(item => !originalPaths.has(item.testPath) || !suiteRoot.test(item.testPath))) throw new Error('A registered case lacks an original test file.');
  const originalRoots = testRoots(originalFiles), currentRoots = [];
  for (const relative of testRoots(currentFiles)) {
    const state = await fs.lstat(path.join(source, relative)).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (!state) continue;
    if (!state.isDirectory()) throw new Error('A current public suite root is not a directory.');
    currentRoots.push(relative);
  }

  const scratch = await fs.mkdtemp(path.join(path.dirname(source), 'rc-diff-'));
  const common = path.join(scratch, 'base'), oldTests = path.join(scratch, 'original');
  const newTests = path.join(scratch, 'current'), workspace = path.join(scratch, 'work');
  const overlay = async (from, to, roots) => {
    for (const relative of roots) await fs.cp(path.join(from, relative), path.join(to, relative), { recursive: true });
  };
  try {
    await fs.mkdir(common);
    await fs.mkdir(oldTests);
    await archiveTree({ revision: witnessCommit, destination: common, gitOptions });
    for (const relative of testRoots(witnessFiles)) await fs.rm(path.join(common, relative), { recursive: true, force: true });
    if (preparedDependencies) await fs.cp(path.join(source, 'oh_modules'), path.join(common, 'oh_modules'), { recursive: true, dereference: true });
    await archiveTree({ revision: baselineCommit, destination: oldTests, paths: originalRoots, gitOptions });
    const currentDigest = await suiteDigest(source, currentRoots);
    await overlay(source, newTests, currentRoots);
    if (await suiteDigest(newTests, currentRoots) !== currentDigest) throw new Error('Current test inputs changed during capture.');
    const originalDigest = await suiteDigest(oldTests, originalRoots);

    const execute = async (tests, roots) => {
      signal?.throwIfAborted();
      await fs.cp(common, workspace, { recursive: true });
      await overlay(tests, workspace, roots);
      try { return await trial(workspace); }
      finally { await fs.rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
    };
    const original = await execute(oldTests, originalRoots);
    const current = original.complete ? await execute(newTests, currentRoots) : { complete: false, cases: [], reason: 'ORIGINAL_SUITE_INCOMPLETE' };
    return { original, current, originalDigest, currentDigest, testInputsUnchanged: originalDigest === currentDigest };
  } finally { await fs.rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
}
