import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';

async function createStorage(t) {
  const dir = await mkdtemp(join(tmpdir(), 'house-instance-lease-'));
  const storage = new DatabaseStorage(join(dir, 'house.db'));
  t.after(async () => {
    if (storage.db) await storage.close();
    await rm(dir, { recursive: true, force: true });
  });
  return storage;
}

test('a live House process exclusively owns its database until close', async (t) => {
  const first = await createStorage(t);
  await first.initialize();
  const lease = first.getInstanceLease();
  assert.equal(lease.hostname, hostname());
  assert.ok(lease.machine_id);
  assert.equal(lease.pid, process.pid);
  assert.ok(lease.owner_id);

  const second = new DatabaseStorage(first.databasePath);
  await assert.rejects(
    second.initialize(),
    /already owned by live process/
  );
  assert.equal(second.db, null);
  assert.equal(first.getInstanceLease().owner_id, lease.owner_id);

  await first.close();
  await second.initialize();
  assert.equal(second.getInstanceLease().pid, process.pid);
  await second.close();
});

test('a dead process lease can be reclaimed without allowing the old owner to release the new lease', async (t) => {
  const first = await createStorage(t);
  await first.initialize();
  const oldOwner = first.getInstanceLease().owner_id;

  // Model a process that no longer exists. The owner ID is deliberately kept
  // to verify that release is compare-and-delete, not a blind row deletion.
  first.getDatabase().prepare(
    "UPDATE house_instance_lease SET pid = 2147483647, process_start_ticks = '1' WHERE id = 'primary'"
  ).run();

  const second = new DatabaseStorage(first.databasePath);
  await second.initialize();
  const newLease = second.getInstanceLease();
  assert.notEqual(newLease.owner_id, oldOwner);

  assert.equal(await first.releaseInstanceLease(), false);
  assert.equal(second.getInstanceLease().owner_id, newLease.owner_id);
  await second.close();
  await first.close();
});

test('a database recorded as owned by another machine fails closed', async (t) => {
  const first = await createStorage(t);
  await first.initialize();
  const originalMachineId = first.getInstanceLease().machine_id;
  first.getDatabase().prepare(
    "UPDATE house_instance_lease SET machine_id = 'different-machine-identity' WHERE id = 'primary'"
  ).run();

  const second = new DatabaseStorage(first.databasePath);
  await assert.rejects(second.initialize(), /different machine/);
  assert.equal(second.db, null);

  first.getDatabase().prepare(
    "UPDATE house_instance_lease SET machine_id = :machine_id WHERE id = 'primary'"
  ).run({ ':machine_id': originalMachineId });
  await first.close();
});
