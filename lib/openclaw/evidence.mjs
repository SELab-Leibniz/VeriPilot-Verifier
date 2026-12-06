import { execFile } from 'node:child_process';
import path from 'node:path';
import { evidencePath, fingerprint } from '../runtime-v2/evidence-state.mjs';

// Preserve the native adapter API while the collector shares this host-neutral
// fingerprint implementation. CLI plugin builds intentionally omit openclaw/.
export { evidencePath, fingerprint, createEvidenceLedger, matchesEvidence } from "../runtime-v2/evidence-state.mjs";

function gitIgnored(root, files) {
  if (!files.length) return Promise.resolve(new Set());
  return new Promise(resolve => {
    const child = execFile('git', ['check-ignore', '--stdin', '-z'], {
      cwd: root, windowsHide: true, encoding: 'utf8', timeout: 2000, maxBuffer: 1024 * 1024,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    }, (error, stdout) => {
      const ignored = !error || error.code === 1 ? stdout.split('\0').filter(Boolean) : [];
      // A parent repository may ignore a separately configured project in
      // its entirety. Its rules do not establish ephemeral files here.
      resolve(new Set(ignored.includes('.') ? [] : ignored));
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(['.', ...files].join('\0') + '\0');
  });
}

// Preserve actual Stop inputs. Earlier host reads of ignored build reports
// are discovery only. A reviewer that uses one can still bind its current bytes.
export async function currentHostEvidencePaths(root, observed) {
  const files = [...new Set([...observed].map(file => evidencePath(root, file)).filter(Boolean))];
  const relative = file => path.relative(root, file).split(path.sep).join('/');
  const ignored = await gitIgnored(root, files.map(relative));
  const current = [];
  for (const file of files) {
    if (!ignored.has(relative(file)) && await fingerprint(file) !== 'missing') current.push(file);
  }
  return current;
}
