import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cleanupOrphanedProcesses,
  createProcessIdentityFile,
  ensureRuntimeDataDir,
  getHouseIdentity,
  getHouseRuntimeId,
  readProcessIdentityFile,
  stopLettaAppServer,
} from '../src/runtime/processManager.js';

test('process identity and runtime paths remain isolated per House data directory', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'house-process-isolation-'));
  const dataDirA = join(root, 'house-a');
  const dataDirB = join(root, 'house-b');
  await Promise.all([mkdir(dataDirA), mkdir(dataDirB)]);
  t.after(() => rm(root, { recursive: true, force: true }));

  const [identityA1, identityA2] = await Promise.all([
    getHouseIdentity(dataDirA),
    getHouseIdentity(dataDirA),
  ]);
  const identityB = await getHouseIdentity(dataDirB);

  assert.equal(identityA1, identityA2);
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
