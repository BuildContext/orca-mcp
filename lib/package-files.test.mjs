/**
 * The npm tarball ships only package.json "files". A runtime module that the
 * server imports but "files" omits passes every checkout-based test and still
 * breaks the published package on startup (even `--version`). Walk the static
 * import graph from the shipped entry points and require every local module.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function shipped(rel) {
  return pkg.files.some((f) => (f.endsWith('/') ? rel.startsWith(f) : rel === f));
}

function localImports(fileRel) {
  const src = fs.readFileSync(path.join(ROOT, fileRel), 'utf8');
  const out = new Set();
  const re = /(?:import|export)\s[^'"]*?from\s+['"](\.{1,2}\/[^'"]+)['"]|import\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g;
  for (const m of src.matchAll(re)) {
    const spec = m[1] || m[2];
    out.add(path.posix.normalize(path.posix.join(path.posix.dirname(fileRel), spec)));
  }
  return [...out];
}

function importGraph(entries) {
  const seen = new Set();
  const queue = [...entries];
  while (queue.length) {
    const rel = queue.shift();
    if (seen.has(rel)) continue;
    seen.add(rel);
    for (const dep of localImports(rel)) queue.push(dep);
  }
  return [...seen];
}

describe('npm package contents', () => {
  it('ships every module the server and shipped scripts import', () => {
    const entries = [pkg.bin['orca-mcp'].replace(/^\.\//, '')];
    for (const f of fs.readdirSync(path.join(ROOT, 'scripts'))) {
      if (f.endsWith('.mjs') && shipped(`scripts/${f}`)) entries.push(`scripts/${f}`);
    }
    const missing = importGraph(entries).filter((rel) => !shipped(rel));
    assert.deepEqual(missing, [], `add to package.json "files": ${missing.join(', ')}`);
  });

  it('ships no test files', () => {
    const listed = pkg.files.filter((f) => /\.test\.mjs$/.test(f));
    assert.deepEqual(listed, []);
  });
});
