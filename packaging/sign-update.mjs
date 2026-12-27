// Run offline against downloaded, reviewed GitHub draft assets.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import assert from 'node:assert/strict';

const dir = process.argv[2] || 'release';
const read = (file) => readFileSync(join(dir, file));
const { version } = JSON.parse(readFileSync('tauri.conf.json'));
assert(/^\d+\.\d+\.\d+$/.test(version));
const sums = read('SHA256SUMS.txt').toString().trim().split(/\r?\n/);
const files = {};
for (const target of [
  'Windows-x64-Setup.exe',
  'Windows-x64-Portable.zip',
  'macOS-arm64.dmg',
  'macOS-x86_64.dmg',
  'Linux-amd64.deb',
]) {
  const name = 'TernTTY-' + version + '-' + target;
  const data = read(name);
  assert(data.length > 0 && data.length <= 256 * 1024 * 1024, name);
  const hash = createHash('sha256').update(data).digest('hex');
  assert(sums.includes(hash + '  ' + name), name + ' does not match the draft');
  files[name] = hash;
}
const notes = readFileSync('CHANGELOG.md', 'utf8')
  .split(/\r?\n## /)[0]
  .trim()
  .slice(0, 4000);
const payload = JSON.stringify({ version, files, notes });
const message = Buffer.from('TernTTY desktop update v1\n' + payload);
const pub = createPublicKey({
  key: {
    kty: 'OKP',
    crv: 'Ed25519',
    x: Buffer.from(readFileSync('src/release.pub', 'utf8').trim(), 'base64').toString('base64url'),
  },
  format: 'jwk',
});
if (process.argv.includes('--verify')) {
  const doc = JSON.parse(read('update.json'));
  assert.equal(doc.payload, payload);
  assert(verify(null, message, pub, Buffer.from(doc.signature, 'base64')));
} else {
  assert(process.env.TERN_SIGNING_KEY, 'Set TERN_SIGNING_KEY outside the repository');
  const key = createPrivateKey(readFileSync(process.env.TERN_SIGNING_KEY));
  const signature = sign(null, message, key);
  assert(verify(null, message, pub, signature), 'Incorrect release key');
  writeFileSync(
    join(dir, 'update.json'),
    JSON.stringify({ payload, signature: signature.toString('base64') }),
    { flag: 'wx' },
  );
}
console.log('Verified update assets for TernTTY', version);
