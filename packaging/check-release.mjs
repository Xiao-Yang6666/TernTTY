import { readFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function read(root, file) {
  return readFileSync(join(root, file), 'utf8');
}

function version(value, source) {
  if (!VERSION.test(value)) throw new Error(`${source} must contain a three-part numeric version`);
  return value;
}

/** Return the first CHANGELOG release heading and all text before the next level-2 heading. */
export function firstNotes(text) {
  const normalized = String(text).replace(/\r\n?/g, '\n');
  const heading = /^## TernTTY v(\d+\.\d+\.\d+)[^\n]*$/m.exec(normalized);
  if (!heading) throw new Error('CHANGELOG has no TernTTY release heading');
  const start = heading.index;
  const next = /^## (?!#)/gm;
  next.lastIndex = start + heading[0].length;
  const nextMatch = next.exec(normalized);
  const notes = normalized.slice(start, nextMatch ? nextMatch.index : normalized.length).trim();
  if (!notes || notes === heading[0]) throw new Error('CHANGELOG release notes are empty');
  return notes;
}

function collectVersion(root, files) {
  const errors = [];
  const values = {};
  for (const [name, file, match] of files) {
    try {
      const text = read(root, file);
      const found = match(text);
      values[name] = version(found, file);
    } catch (error) {
      errors.push(error.message);
    }
  }
  return { values, errors };
}

export function checkRelease(root = process.cwd()) {
  root = resolve(root);
  const errors = [];
  const requiredFiles = [
    'Cargo.toml', 'Cargo.lock', 'crates/backup/Cargo.toml', 'package.json', 'package-lock.json',
    'LICENSE', 'NOTICE', 'CHANGELOG.md', 'tauri.conf.json', 'packaging/windows.nsi',
    'packaging/windows.ps1', '.github/workflows/ci.yml', '.github/workflows/release.yml',
    'packaging/check-release.mjs',
  ];
  for (const file of requiredFiles) if (!existsSync(join(root, file))) errors.push(`missing release file ${file}`);

  const versions = collectVersion(root, [
    ['tauri', 'tauri.conf.json', (text) => JSON.parse(text).version],
    ['cargo', 'Cargo.toml', (text) => /^version\s*=\s*"([^"]+)"/m.exec(text)?.[1]],
    ['lock', 'Cargo.lock', (text) => /name\s*=\s*"terntty"\s*\r?\nversion\s*=\s*"([^"]+)"/m.exec(text)?.[1]],
    ['nsi', 'packaging/windows.nsi', (text) => /!ifndef VERSION[\s\S]*?!define VERSION\s+"([^"]+)"/m.exec(text)?.[1]],
    ['changelog', 'CHANGELOG.md', (text) => /^## TernTTY v(\d+\.\d+\.\d+)/m.exec(text)?.[1]],
  ]);
  errors.push(...versions.errors);
  const knownVersions = Object.entries(versions.values);
  if (knownVersions.length && new Set(knownVersions.map(([, value]) => value)).size !== 1) {
    errors.push(`version mismatch: ${knownVersions.map(([name, value]) => `${name}=${value}`).join(', ')}`);
  }

  let cargo = '';
  let backupCargo = '';
  let packageJson;
  let packageLock;
  let license = '';
  let notice = '';
  let changelog = '';
  let windowsPs1 = '';
  let releaseWorkflow = '';
  let ciWorkflow = '';
  try { cargo = read(root, 'Cargo.toml'); } catch { /* reported above */ }
  try { backupCargo = read(root, 'crates/backup/Cargo.toml'); } catch { /* reported above */ }
  try { packageJson = JSON.parse(read(root, 'package.json')); } catch (error) { errors.push(`invalid package.json: ${error.message}`); }
  try { packageLock = JSON.parse(read(root, 'package-lock.json')); } catch (error) { errors.push(`invalid package-lock.json: ${error.message}`); }
  try { license = read(root, 'LICENSE'); } catch { /* reported above */ }
  try { notice = read(root, 'NOTICE'); } catch { /* reported above */ }
  try { changelog = read(root, 'CHANGELOG.md'); } catch { /* reported above */ }
  try { windowsPs1 = read(root, 'packaging/windows.ps1'); } catch { /* reported above */ }
  try { releaseWorkflow = read(root, '.github/workflows/release.yml'); } catch { /* reported above */ }
  try { ciWorkflow = read(root, '.github/workflows/ci.yml'); } catch { /* reported above */ }

  if (cargo && !/^license\s*=\s*"/m.test(cargo) && !/^license-file\s*=\s*"LICENSE"\s*$/m.test(cargo)) {
    errors.push('Cargo.toml must use license-file = "LICENSE"');
  }
  if (backupCargo && !/^license-file\s*=\s*"\.\.\/\.\.\/LICENSE"\s*$/m.test(backupCargo)) {
    errors.push('backup crate must use license-file = "../../LICENSE"');
  }
  if (cargo) {
    for (const feature of ['Win32_UI_Shell', 'Win32_Graphics_Gdi', 'Win32_System_LibraryLoader']) {
      if (!cargo.includes(feature)) errors.push(`Cargo.toml is missing windows-sys feature ${feature}`);
    }
    if (!/\[profile\.release\][\s\S]*?\blto\s*=\s*"thin"[\s\S]*?\bcodegen-units\s*=\s*1[\s\S]*?\bstrip\s*=\s*"symbols"/.test(cargo)) {
      errors.push('Cargo.toml release profile must use thin LTO, one codegen unit and symbol stripping');
    }
  }
  if (packageJson?.license !== 'SEE LICENSE IN LICENSE') errors.push('package.json root license must be SEE LICENSE IN LICENSE');
  if (packageLock?.packages?.['']?.license !== 'SEE LICENSE IN LICENSE') errors.push('package-lock.json root license must be SEE LICENSE IN LICENSE');

  if (!license.startsWith('MIT + NO CLAUDE License (MITNC-1.0)')) errors.push('LICENSE is not the MITNC-1.0 project license');
  if (!license.includes('SPDX-License-Identifier: LicenseRef-MITNC-1.0')) errors.push('LICENSE is missing the MITNC-1.0 SPDX identifier');
  if (!license.includes('Copyright (c) 2026 TernTTY contributors')) errors.push('LICENSE has the wrong copyright holder');
  if (/\[yyyy\]|<COPYRIGHT_HOLDER>/.test(license)) errors.push('LICENSE contains an unreplaced template placeholder');
  if (!notice.includes('Copyright 2026 TernTTY contributors') || !notice.includes('Third-party')) errors.push('NOTICE is missing project or third-party attribution');
  if (changelog) {
    try {
      const notes = firstNotes(changelog);
      if (!/\n- |\n\*\*|\n###? /.test(`\n${notes}`)) errors.push('CHANGELOG first release has no body');
    } catch (error) { errors.push(error.message); }
  }

  const manifest = [
    'packaging/check-release.mjs', 'src/approval_notify.rs', 'ui/term-coords.js', 'ui/mcp-access.css',
    'tests/release.test.mjs', '.github/workflows/ci.yml', '.github/workflows/release.yml',
    'LICENSE', 'NOTICE', 'README.md', 'README.en.md', 'CONTRIBUTING.md', 'CHANGELOG.md',
    'package.json', 'package-lock.json', 'Cargo.toml', 'Cargo.lock', 'crates/backup/Cargo.toml',
  ];
  if (windowsPs1) {
    for (const file of manifest) if (!windowsPs1.includes(file)) errors.push(`source package manifest omits ${file}`);
  }
  if (releaseWorkflow) {
    if (releaseWorkflow.includes('CARGO_PROFILE_RELEASE_STRIP: debuginfo')) errors.push('release workflow overrides symbol stripping');
    if (!releaseWorkflow.includes('node packaging/check-release.mjs')) errors.push('release workflow does not run check-release');
    if (!releaseWorkflow.includes('cargo test --locked --release -p terntty')) errors.push('release workflow omits terntty tests');
    if (!releaseWorkflow.includes('cargo test --locked --release -p tern-backup')) errors.push('release workflow omits tern-backup tests');
  }
  if (ciWorkflow) {
    for (const os of ['windows', 'ubuntu', 'macos']) if (!ciWorkflow.toLowerCase().includes(os)) errors.push(`CI workflow omits ${os}`);
    if (!ciWorkflow.includes('contents: read') || !ciWorkflow.includes('persist-credentials: false')) errors.push('CI workflow lacks read-only checkout permissions');
    if (!ciWorkflow.includes('node packaging/check-release.mjs')) errors.push('CI workflow does not run check-release');
  }
  if (errors.length) throw new Error(errors.join('\n'));
  return { version: versions.values.tauri, notes: firstNotes(changelog) };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const notesIndex = process.argv.indexOf('--notes');
  const root = process.cwd();
  const result = checkRelease(root);
  if (notesIndex !== -1) {
    const file = process.argv[notesIndex + 1];
    if (!file) throw new Error('--notes requires a file path');
    const notes = firstNotes(readFileSync(resolve(file), 'utf8'));
    process.stdout.write(`${notes}\n`);
  }
  process.stdout.write(`Release metadata OK for TernTTY ${result.version}\n`);
}
