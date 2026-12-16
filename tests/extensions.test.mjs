import test from 'node:test';
import { createHash, createPublicKey, verify } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validatePack, parsePack, widgetText, restorePacks } from '../ui/extension-api.js';
import { mergeHistory } from '../ui/history.js';
const load = (name) => readFileSync(new URL('../' + name, import.meta.url), 'utf8');
const theme = parsePack(load('extensions/sakura.json'));
test('bundled themes and community packages validate', () => {
  const packs = JSON.parse(load('ui/themes.json'));
  assert.equal(new Set(packs.map((p) => validatePack(p, true).id)).size, 6);
  for (const name of ['uptime', 'utc'])
    assert.equal(parsePack(load('extensions/' + name + '.json')).kind, 'widget');
  assert.equal(widgetText('session-duration', null, null), '');
  assert.equal(widgetText('session-duration', 3661001, 1), '01:01:01');
  assert.equal(widgetText('utc-clock', 0), 'UTC 00:00');
});
test('reject code, reserved ids, low contrast, invalid colors and oversized input', () => {
  for (const change of [
    { script: 'x' },
    { kind: 'script' },
    { id: 'tern.sample' },
    { api: 2 },
    { ui: { ...theme.ui, text: theme.ui.bg } },
    { ui: { ...theme.ui, accent: 'url(test)' } },
    { terminal: { ...theme.terminal, ansi: [] } },
  ]) {
    assert.throws(() => validatePack({ ...theme, ...change }));
  }
  assert.equal(validatePack({ ...theme, version: '2.0.0' }).version, '2.0.0');
  assert.throws(() => validatePack({ ...theme, version: '<script>' }));
  assert.throws(() => parsePack(' '.repeat(32769)));
  assert.deepEqual(restorePacks([{}, null, theme, theme]), [theme]);
});
test('alert correlation, separate devices, escalation and retention', () => {
  const items = [{ title: '多次失败', source: 'SSH', ip: '192.0.2.1', at: 600 }];
  const first = mergeHistory([], 'one', 'a', items);
  assert.equal(first.added.length, 1);
  assert.equal(mergeHistory(first.history, 'one', 'a', items).added.length, 0);
  assert.equal(mergeHistory(first.history, 'two', 'b', items).added.length, 1);
  items[0].title = '失败后成功';
  assert.equal(mergeHistory(first.history, 'one', 'a', items).added.length, 1);
  assert.equal(
    mergeHistory(first.history, 'one', 'a', [], Date.now() + 8 * 86400000).history.length,
    0,
  );
  const many = Array.from({ length: 60 }, (_, i) => ({ ...items[0], ip: String(i) }));
  assert.equal(mergeHistory([], 'one', 'a', many).history.length, 50);
});
test('ongoing incident will notify again after fifteen minutes', () => {
  const item = { title: 'failure', source: 'SSH', ip: '192.0.2.1', at: 1234 };
  let batch = mergeHistory([], 'one', 'host', [item]);
  batch = mergeHistory(batch.history, 'one', 'host', [{ ...item, at: 1534 }]);
  assert.equal(batch.added.length, 0);
  batch = mergeHistory(batch.history, 'one', 'host', [{ ...item, at: 2134 }]);
  assert.equal(batch.added.length, 1);
});
test('offline catalog hashes, signatures and ABI are distributable', () => {
  const index = JSON.parse(load('extensions/index.json'));
  assert.equal(index.api, 1);
  assert.equal(index.entries.length, 7);
  for (const { file, sha256 } of index.entries) {
    const raw = load('extensions/' + file);
    assert.equal(createHash('sha256').update(raw).digest('hex'), sha256);
    if (file.endsWith('.json')) {
      parsePack(raw);
      continue;
    }
    const { payload, key, signature } = JSON.parse(raw);
    assert.equal(key, load('src/release.pub').trim());
    const signer = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(key, 'base64').toString('base64url') },
      format: 'jwk',
    });
    assert(verify(null, Buffer.from(payload), signer, Buffer.from(signature, 'base64')));
    const { manifest, wasm } = JSON.parse(payload);
    const entry = index.entries.find((item) => item.file === file);
    assert.equal(entry.id, manifest.id);
    assert.equal(entry.version, manifest.version);
    if (file === 'docker.tern')
      assert.deepEqual(
        manifest.mcp.map((m) => m.name),
        [
          'list',
          'logs',
          'search_logs',
          'log_summary',
          'log_context',
          'start',
          'stop',
          'restart',
          'list_dir',
          'read_file',
          'write_file',
          'make_dir',
        ],
      );
    const mod = new WebAssembly.Module(Buffer.from(wasm, 'base64'));
    assert.equal(WebAssembly.Module.imports(mod).length, 0);
  }
});
import { logRows, filterRows } from '../ui/log-lines.js';
test('log levels, timestamps and typed filter compose', () => {
  const rows = logRows(
    '2026-12-16T02:19:56.416Z ERR pool\n\u001b[31mERROR api\u001b[0m\nWARN test\nWARNING\nINFO zero errors\nFATAL exception\njava.io.IOException\n{"level":"error"}\nDEBUG SQL\n',
  );
  assert.equal(rows[0].stamp, '2026-12-16T02:19:56.416Z ');
  assert.equal(filterRows(rows, 'error', '').length, 5);
  assert.equal(filterRows(rows, 'warn', '').length, 2);
  assert.equal(filterRows(rows, 'error', 'API')[0].body, 'ERROR api');
  assert.equal(filterRows(rows, 'all', 'SQL').length, 1);
});
