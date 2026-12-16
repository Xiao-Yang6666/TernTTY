// Node 18+, no registry or network required. Signing keys stay outside the project.
import {
  generateKeyPairSync,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
  createHash,
} from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strict as assert } from 'node:assert';
const root = dirname(fileURLToPath(import.meta.url));
const keyPath = process.env.TERN_SIGNING_KEY;
const [op, ...args] = process.argv.slice(2);
function pub(key) {
  return Buffer.from(createPublicKey(key).export({ format: 'jwk' }).x, 'base64url').toString(
    'base64',
  );
}
function pack(manifest, wasm, out, key) {
  const m = JSON.parse(readFileSync(manifest, 'utf8'));
  assert(
    m.kind === 'tool' && m.api === 1 && /^[a-z][a-z0-9-]{0,30}\.[a-z][a-z0-9-]{0,30}$/.test(m.id),
    'Use a v1 tool manifest and author.name ID',
  );
  assert(
    ['events.read', 'files.clamav', 'sessions.count', 'docker.containers'].includes(m.capability),
    'unknown capability',
  );
  assert(
    m.presentation === undefined || ['panel', 'window'].includes(m.presentation),
    'invalid presentation',
  );
  if (m.mcp !== undefined) {
    assert(Array.isArray(m.mcp) && m.mcp.length <= 2, 'invalid MCP tools');
    const names = new Set(),
      ops = new Set();
    for (const tool of m.mcp) {
      assert(
        m.capability === 'docker.containers' &&
          ['docker.list', 'docker.logs'].includes(tool.operation),
        'invalid MCP capability',
      );
      assert(
        Object.keys(tool).length === 2 &&
          typeof tool.name === 'string' &&
          /^[a-z][a-z0-9_]{0,23}$/.test(tool.name) &&
          !names.has(tool.name) &&
          !ops.has(tool.operation),
        'invalid or duplicate MCP tool',
      );
      names.add(tool.name);
      ops.add(tool.operation);
    }
  }
  assert(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(m.version), 'Use major.minor.patch');
  if (m.id.startsWith('tern.'))
    assert.equal(
      readFileSync(join(root, '../src/release.pub'), 'utf8').trim(),
      pub(key),
      'tern namespace is reserved',
    );
  const bytes = readFileSync(wasm);
  assert(bytes.length <= 768 * 1024);
  const module = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(module).length, 0, 'No imports allowed');
  const exports = WebAssembly.Module.exports(module);
  for (const name of ['memory', 'tern_alloc', 'tern_run'])
    assert(
      exports.some((e) => e.name === name),
      'missing export ' + name,
    );
  const payload = JSON.stringify({ manifest: m, wasm: bytes.toString('base64') });
  const doc = {
    payload,
    key: pub(key),
    signature: sign(null, Buffer.from(payload), key).toString('base64'),
  };
  assert(
    verify(null, Buffer.from(payload), createPublicKey(key), Buffer.from(doc.signature, 'base64')),
  );
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(doc));
  console.log(m.id, m.version, bytes.length, 'bytes', out);
  console.log(
    'SHA-256 public key',
    createHash('sha256')
      .update(Buffer.from(pub(key), 'base64'))
      .digest('hex'),
  );
}
if (op === 'keygen') {
  assert(keyPath, 'Set TERN_SIGNING_KEY to an unused private file path');
  const key = generateKeyPairSync('ed25519').privateKey;
  mkdirSync(dirname(resolve(keyPath)), { recursive: true });
  writeFileSync(keyPath, key.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 });
  console.log('Public key', pub(key));
  console.log(
    'SHA-256',
    createHash('sha256')
      .update(Buffer.from(pub(key), 'base64'))
      .digest('hex'),
  );
} else if (op === 'index') {
  const entries = args.map((name) => {
    const data = readFileSync(name);
    return {
      file: name.split(/[\\/]/).pop(),
      sha256: createHash('sha256').update(data).digest('hex'),
    };
  });
  console.log(JSON.stringify({ api: 1, entries }, null, 2));
} else {
  assert(keyPath, 'Set TERN_SIGNING_KEY');
  const key = createPrivateKey(readFileSync(keyPath));
  if (op === 'release') {
    const anchor = join(root, '../src/release.pub');
    if (!existsSync(anchor)) writeFileSync(anchor, pub(key) + '\n', { flag: 'wx' });
    assert.equal(
      readFileSync(anchor, 'utf8').trim(),
      pub(key),
      'This key does not match this build. Use pack with your own namespace.',
    );
    for (const id of ['logs', 'clam', 'overview', 'docker']) {
      pack(
        join(root, id, 'manifest.json'),
        join(root, 'target/wasm32-unknown-unknown/release/tern_' + id + '.wasm'),
        join(root, '../extensions', id + '.tern'),
        key,
      );
    }
  } else if (op === 'pack' && args.length === 3) pack(...args, key);
  else
    throw Error(
      'Usage: node plugins/pack.mjs keygen | pack manifest.json module.wasm output.tern | release | index files...',
    );
}
