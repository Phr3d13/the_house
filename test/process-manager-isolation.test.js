import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cleanupOrphanedProcesses,
  createProcessIdentityFile,
  ensureRuntimeDataDir,
  getHouseIdentity,
  getHouseRuntimeId,
  getLettaAppServerPIDs,
  getProcessStartTime,
  readProcessIdentityFile,
  startLettaAppServer,
  stopLettaAppServer,
} from '../src/runtime/processManager.js';

test('process identity and runtime paths remain isolated per House data directory', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'house-process-isolation-'));
  const dataDirA = join(root, 'house-a');
  const dataDirB = join(root, 'house-b');
  await Promise.all([mkdir(dataDirA), mkdir(dataDirB)]);
  t.after(() => rm(root, { recursive: true, force: true }));

  // Exercise many simultaneous first-use calls against the same empty
  // data directory. Every caller must observe the one complete stable ID.
  const identitiesA = await Promise.all(
    Array.from({ length: 24 }, () => getHouseIdentity(dataDirA)),
  );
  const identityA1 = identitiesA[0];
  const identityB = await getHouseIdentity(dataDirB);

  assert.ok(identitiesA.every(identity => identity === identityA1));
  assert.notEqual(identityA1, identityB);
  const runtimeIdA1 = getHouseRuntimeId(identityA1);
  const runtimeIdA2 = getHouseRuntimeId(identityA1);
  assert.notEqual(runtimeIdA1, runtimeIdA2);
  assert.match(runtimeIdA1, new RegExp(identityA1.slice(0, 8)));

  const runtimeDirA = await ensureRuntimeDataDir(dataDirA);
  const runtimeDirB = await ensureRuntimeDataDir(dataDirB);
  assert.notEqual(runtimeDirA, runtimeDirB);

  await createProcessIdentityFile(process.pid, 'runtime-a', identityA1, Date.now(), dataDirA);
  await createProcessIdentityFile(process.pid, 'runtime-b', identityB, Date.now(), dataDirB);

  const recordA = await readProcessIdentityFile(process.pid, dataDirA);
  const recordB = await readProcessIdentityFile(process.pid, dataDirB);
  assert.equal(recordA.houseIdentity, identityA1);
  assert.equal(recordA.runtimeId, 'runtime-a');
  assert.equal(recordB.houseIdentity, identityB);
  assert.equal(recordB.runtimeId, 'runtime-b');
  assert.equal(await readProcessIdentityFile(process.pid, join(root, 'missing-house')), null);
});


test('starting a runtime refuses to spawn beside an existing verified House-owned Letta server', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'house-orphan-runtime-'));
  const dataDir = join(root, 'house-data');
  await mkdir(dataDir);
  const houseIdentity = await getHouseIdentity(dataDir);
  const fakeLettaPath = join(root, 'letta.js');
  await writeFile(fakeLettaPath, 'setInterval(() => {}, 1000);');

  const child = spawn(process.execPath, [fakeLettaPath, 'server'], { stdio: 'ignore' });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await new Promise(resolve => child.once('exit', resolve));
    }
    await rm(root, { recursive: true, force: true });
  });

  const startTime = await getProcessStartTime(child.pid);
  assert.ok(startTime);
  await createProcessIdentityFile(
    child.pid,
    `prior-runtime-${houseIdentity.slice(0, 8)}`,
    houseIdentity,
    startTime,
    dataDir,
  );

  await assert.rejects(
    startLettaAppServer({
      dataDir,
      houseIdentity,
      runtimeId: 'new-runtime-session',
    }),
    new RegExp(`Existing verified House-owned process.*PID ${child.pid}`),
  );
  assert.equal(child.exitCode, null, 'startup refusal must not terminate the existing process');
  assert.equal(child.signalCode, null);
});

test('Letta process discovery finds both supported server command forms', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'house-process-discovery-'));
  const dataDir = join(root, 'house-data');
  await mkdir(dataDir);
  const houseIdentity = await getHouseIdentity(dataDir);
  const fakeLettaPath = join(root, 'fake-letta.js');
  await writeFile(fakeLettaPath, 'setInterval(() => {}, 1000);');

  const cliShimChild = spawn(process.execPath, [fakeLettaPath, 'letta', 'server'], { stdio: 'ignore' });
  const entryPointChild = spawn(process.execPath, [fakeLettaPath, 'letta.js', 'server'], { stdio: 'ignore' });
  const children = [cliShimChild, entryPointChild];
  await Promise.all(children.map(child => new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  })));

  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await new Promise(resolve => child.once('exit', resolve));
      }
    }
    await rm(root, { recursive: true, force: true });
  });

  for (const [index, child] of children.entries()) {
    const startTime = await getProcessStartTime(child.pid);
    assert.ok(startTime);
    await createProcessIdentityFile(
      child.pid,
      `discovery-${houseIdentity.slice(0, 8)}-runtime-${index}`,
      houseIdentity,
      startTime,
      dataDir,
    );
  }

  const discovered = await getLettaAppServerPIDs(dataDir);
  assert.deepEqual(new Set(discovered), new Set(children.map(child => child.pid)));
});

test('Letta process discovery fails closed when pgrep is unavailable', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'house-process-scan-failure-'));
  const dataDir = join(root, 'house-data');
  await mkdir(dataDir);
  await getHouseIdentity(dataDir);
  t.after(() => rm(root, { recursive: true, force: true }));

  const originalPath = process.env.PATH;
  try {
    process.env.PATH = root;
    await assert.rejects(
      getLettaAppServerPIDs(dataDir),
      /Unable to verify existing Letta app-server processes:.*ENOENT/i,
    );
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});


test('orphan cleanup refuses to run without an explicit House data directory', async () => {
  const result = await cleanupOrphanedProcesses();
  assert.equal(result.detected, 0);
  assert.equal(result.terminated, 0);
  assert.match(result.errors[0].error, /explicit House data directory/i);
});


test('runtime process stop fails closed without explicit matching ownership metadata', async () => {
  let signals = 0;
  const child = {
    pid: 424242,
    exitCode: null,
    signalCode: null,
    kill() { signals += 1; },
  };

  await assert.rejects(
    stopLettaAppServer({ process: child, pid: child.pid, runtimeId: 'runtime-a', houseIdentity: 'house-a' }),
    /explicit House data directory/i,
  );
  await assert.rejects(
    stopLettaAppServer({
      process: child,
      pid: child.pid + 1,
      runtimeId: 'runtime-a',
      houseIdentity: 'house-a',
      dataDir: '/tmp/house-a',
    }),
    /matching retained ChildProcess handle/i,
  );
  await assert.rejects(
    stopLettaAppServer({
      process: child,
      pid: child.pid,
      runtimeId: 'runtime-a',
      dataDir: '/tmp/house-a',
    }),
    /complete House and runtime identity/i,
  );

  assert.equal(signals, 0, 'invalid process metadata must never send a signal');
});
