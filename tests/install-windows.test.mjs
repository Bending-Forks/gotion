import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const windows = process.platform === 'win32';
// Every PowerShell at hand: PowerShell 7 wherever it is, and on Windows the Windows PowerShell 5.1 that ships with it.
// Each by its full path, since the runs below have only the fakes on PATH
const shells = (windows ? ['pwsh', 'powershell'] : ['pwsh']).flatMap((name) => {
  const home = spawnSync(name, ['-NoProfile', '-Command', '$PSHOME'], { encoding: 'utf8' });
  return home.status === 0 ? [{ name, path: join(home.stdout.trim(), windows ? `${name}.exe` : name) }] : [];
});

// What the fake wsl and docker do, driven by FAKE_* variables; each call is logged as JSON
const fakeSource = `
import { appendFileSync } from 'node:fs';
const [name, ...args] = process.argv.slice(2);
const env = process.env;
appendFileSync(env.FAKE_LOG, JSON.stringify({ name, args, WSLENV: env.WSLENV ?? null }) + '\\n');
if (name === 'docker') process.exit(env.FAKE_DOCKER_DOWN ? 1 : 0);
const exec = args.indexOf('--exec');
const command = args.slice(exec + 1);
if (env.FAKE_NO_DISTRO) process.exit(1);
if (command[0] === 'sh') {
  process.stdout.write((env.FAKE_DISTRO_NAME ?? 'Ubuntu') + '\\n' + (env.FAKE_KERNEL ?? '6.6.87.2-microsoft-standard-WSL2') + '\\n');
  process.exit(0);
}
if (command[0] === 'docker') process.exit(env.FAKE_WSL_DOCKER_DOWN ? 1 : 0);
if (command[0] === 'bash') process.exit(Number(env.FAKE_INSTALL_EXIT ?? 0));
process.exit(2);
`;

function sandbox({ docker = true, crlf = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gotion-install-windows-'));
  const repo = join(dir, 'repo');
  const scripts = join(repo, 'deploy', 'kubernetes');
  const bin = join(dir, 'bin');
  mkdirSync(scripts, { recursive: true });
  mkdirSync(bin);
  copyFileSync(join(root, 'deploy/kubernetes/install.ps1'), join(scripts, 'install.ps1'));
  // crlf names the file that gets Windows line endings
  mkdirSync(join(scripts, 'traefik'));
  const files = {
    'install.sh': ['#!/usr/bin/env bash', 'echo install'],
    'secrets.sh': ['#!/bin/sh', 'echo secrets'],
    'kustomization.yaml': ['kind: Kustomization', 'images:'],
    'traefik/dynamic.yaml': ['http:', '  routers: {}'],
  };
  for (const [file, lines] of Object.entries(files)) {
    writeFileSync(join(scripts, file), [...lines, ''].join(file === crlf ? '\r\n' : '\n'));
  }
  const fake = join(bin, 'fake.mjs');
  writeFileSync(fake, fakeSource);
  for (const name of docker ? ['wsl', 'docker'] : ['wsl']) {
    if (windows) {
      writeFileSync(join(bin, `${name}.cmd`), `@"${process.execPath}" "${fake}" ${name} %*\r\n`);
    } else {
      writeFileSync(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${fake}" ${name} "$@"\n`);
      chmodSync(join(bin, name), 0o755);
    }
  }
  const log = join(dir, 'calls.log');

  const run = (shell, args = [], env = {}) => {
    const clean = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^(PATH|WSLENV)$|^(GHCR_|GOTION_|FAKE_)/i.test(key)),
    );
    const result = spawnSync(shell.path, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(scripts, 'install.ps1'), ...args], {
      encoding: 'utf8',
      env: { ...clean, PATH: bin, FAKE_LOG: log, ...env },
    });
    const calls = existsSync(log)
      ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
      : [];
    return { ...result, calls, install: calls.find((call) => call.name === 'wsl' && call.args.includes('bash')) };
  };

  return { repo, run, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

if (shells.length === 0) test('the Windows installer', { skip: 'needs PowerShell' }, () => {});

for (const shell of shells) {
  test(`${shell.name}: runs install.sh in the default WSL distribution with every argument as it is`, (t) => {
    const box = sandbox();
    t.after(box.cleanup);
    const { status, install, stderr } = box.run(shell, ['--build', '--tag', 'abc 1', '--admin-email', 'me@example.org']);
    assert.equal(status, 0, stderr);
    const exec = install.args.indexOf('--exec');
    assert.deepEqual(install.args.slice(exec + 1), ['bash', 'deploy/kubernetes/install.sh', '--build', '--tag', 'abc 1', '--admin-email', 'me@example.org']);
    assert.equal(install.args[install.args.indexOf('--cd') + 1].replace(/[\\/]+$/, ''), box.repo);
    assert.ok(!install.args.includes('-d'), 'the default distribution needs no -d');
  });

  test(`${shell.name}: runs install.sh in the distribution GOTION_WSL_DISTRO names`, (t) => {
    const box = sandbox();
    t.after(box.cleanup);
    const { status, calls, stderr } = box.run(shell, [], { GOTION_WSL_DISTRO: 'Debian', FAKE_DISTRO_NAME: 'Debian' });
    assert.equal(status, 0, stderr);
    for (const call of calls.filter((c) => c.name === 'wsl')) {
      assert.deepEqual(call.args.slice(0, 2), ['-d', 'Debian']);
    }
  });

  test(`${shell.name}: passes the exit status of install.sh on`, (t) => {
    const box = sandbox();
    t.after(box.cleanup);
    assert.equal(box.run(shell, [], { FAKE_INSTALL_EXIT: '3' }).status, 3);
  });

  test(`${shell.name}: forwards to WSL only the variables of install.sh that are set, keeping WSLENV`, (t) => {
    const box = sandbox();
    t.after(box.cleanup);
    const { status, install, stderr } = box.run(shell, [], { WSLENV: 'FOO/u', GHCR_TOKEN: 't', GOTION_ADMIN_PASSWORD: 'secret123' });
    assert.equal(status, 0, stderr);
    assert.deepEqual(install.WSLENV.split(':').sort(), ['FOO/u', 'GHCR_TOKEN', 'GOTION_ADMIN_PASSWORD'].sort());
  });

  const refusals = [
    ['no WSL distribution', {}, { FAKE_NO_DISTRO: '1' }, /wsl --install/],
    ['a WSL 1 distribution', {}, { FAKE_KERNEL: '4.4.0-19041-Microsoft' }, /wsl --set-version Ubuntu 2/],
    ['the distribution of Docker Desktop', {}, { FAKE_DISTRO_NAME: 'docker-desktop' }, /GOTION_WSL_DISTRO/],
    ['no Docker Desktop', { docker: false }, {}, /winget install Docker\.DockerDesktop/],
    ['a stopped Docker Desktop', {}, { FAKE_DOCKER_DOWN: '1' }, /start Docker Desktop/i],
    ['no Docker in the distribution', {}, { FAKE_WSL_DOCKER_DOWN: '1' }, /WSL integration.*Ubuntu/],
    ['a script with Windows line endings', { crlf: 'install.sh' }, {}, /deploy\/kubernetes\/install\.sh .*Remove-Item -Recurse deploy\\kubernetes; git checkout -- deploy\/kubernetes/],
    ['a manifest with Windows line endings', { crlf: 'traefik/dynamic.yaml' }, {}, /deploy\/kubernetes\/traefik\/dynamic\.yaml .*Remove-Item -Recurse deploy\\kubernetes; git checkout -- deploy\/kubernetes/],
  ];

  for (const [name, options, env, message] of refusals) {
    test(`${shell.name}: stops before install.sh with ${name}`, (t) => {
      const box = sandbox(options);
      t.after(box.cleanup);
      const { status, install, stderr } = box.run(shell, ['--build'], env);
      assert.equal(status, 1);
      assert.match(stderr, message);
      assert.equal(install, undefined);
    });
  }
}
