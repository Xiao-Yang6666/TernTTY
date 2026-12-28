import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRelease, firstNotes } from '../packaging/check-release.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const releaseVersion = JSON.parse(readFileSync(join(root, 'tauri.conf.json'), 'utf8')).version;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'terntty-release-'));
  for (const file of [
    'Cargo.toml', 'Cargo.lock', 'package.json', 'package-lock.json', 'LICENSE', 'NOTICE',
    'CHANGELOG.md', 'tauri.conf.json', 'packaging/windows.nsi', 'packaging/windows.ps1',
    '.github/workflows/ci.yml', '.github/workflows/release.yml', 'packaging/check-release.mjs',
    'crates/backup/Cargo.toml',
  ]) {
    const destination = join(dir, file);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(join(root, file), destination);
  }
  return dir;
}

test('release metadata in the repository is consistent', () => {
  assert.equal(checkRelease(root).version, releaseVersion);
});

test('firstNotes accepts CRLF and keeps subheadings and body', () => {
  const notes = firstNotes('intro\r\n## TernTTY v1.2.3\r\n\r\n- one\r\n### Detail\r\ntext\r\n## TernTTY v1.2.2\r\n- old');
  assert.equal(notes, '## TernTTY v1.2.3\n\n- one\n### Detail\ntext');
});

test('firstNotes rejects a missing or empty release section', () => {
  assert.throws(() => firstNotes('## TernTTY v1.2.3\n## TernTTY v1.2.2\n- old'));
  assert.throws(() => firstNotes('## Other\n- text'));
});

test('version mismatches fail the release gate', () => {
  const dir = fixture();
  try {
    const file = join(dir, 'tauri.conf.json');
    const config = JSON.parse(readFileSync(file, 'utf8'));
    config.version = config.version === '1.0.0' ? '2.0.0' : '1.0.0';
    writeFileSync(file, JSON.stringify(config));
    assert.throws(() => checkRelease(dir), /version mismatch/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('license placeholders and source manifest omissions fail', () => {
  const dir = fixture();
  try {
    writeFileSync(join(dir, 'LICENSE'), readFileSync(join(dir, 'LICENSE'), 'utf8').replace('TernTTY contributors', '<COPYRIGHT_HOLDER>'));
    assert.throws(() => checkRelease(dir), /MITNC-1.0|placeholder|copyright/i);
    const clean = fixture();
    try {
      const file = join(clean, 'packaging/windows.ps1');
      writeFileSync(file, readFileSync(file, 'utf8').replace("'src/approval_notify.rs',", "'src/approval_notify-missing.rs',"));
      assert.throws(() => checkRelease(clean), /source package manifest omits src\/approval_notify\.rs/);
    } finally { rmSync(clean, { recursive: true, force: true }); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('backup crate version remains independent of release version', () => {
  const dir = fixture();
  try {
    const file = join(dir, 'crates/backup/Cargo.toml');
    writeFileSync(file, readFileSync(file, 'utf8').replace('version="1.0.0"', 'version="9.9.9"'));
    assert.equal(checkRelease(dir).version, releaseVersion);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
