import test from 'node:test';
import assert from 'node:assert/strict';
import { HouseAPI } from '../src/api/v1.js';

function makeFixture() {
  const residents = new Map([[
    'resident-a',
    {
      id: 'resident-a',
      name: 'Resident A',
      system_prompt: 'A test resident.',
      status: 'active',
      runtime_info: null,
      state: { configuration: { model: 'ollama/test-model' } },
    },
  ]]);
  const storage = {
    getResident: id => structuredClone(residents.get(id) || null),
    updateResident(id, updates) {
      const current = residents.get(id);
      if (!current) return null;
      const updated = { ...current, ...structuredClone(updates) };
      residents.set(id, updated);
      return structuredClone(updated);
    },
    listResidents: () => ({
      data: [...residents.values()].map(row => structuredClone(row)),
      pagination: { page: 1, per_page: 20, total: residents.size, total_pages: 1 },
    }),
    listResidentCapabilityControls: () => [
      { capability: 'house_doctor', enabled: true },
      { capability: 'house_workspace_write', enabled: false },
    ],
    getResidentAutonomySettings: () => ({ enabled: false, timeout_ms: 1800000 }),
  };
  return { storage, residents };
}

test('sidebar visibility is persisted as resident UI state and defaults existing residents to visible', async () => {
  const { storage, residents } = makeFixture();
  const api = new HouseAPI(storage);

  const before = api.listResidents();
  assert.equal(before.data.data[0].sidebar_visible, true,
    'legacy residents without a visibility preference remain in the sidebar');
  assert.ok(before.data.data[0].enabled_capabilities.includes('house_datetime'),
    'default-on House capabilities are reflected in the manager summary');
  assert.ok(before.data.data[0].enabled_capabilities.includes('house_doctor'),
    'explicitly enabled House capabilities are reflected in the manager summary');
  assert.ok(!before.data.data[0].enabled_capabilities.includes('house_workspace_write'),
    'explicitly disabled House capabilities are excluded from the manager summary');
  assert.ok(!before.data.data[0].enabled_capabilities.includes('house_system_resources'),
    'capabilities requiring an explicit grant remain off by default');

  const hidden = await api.updateResident('resident-a', {
    sidebar_visible: false,
    configuration: { model: 'ollama/updated-model' },
  });
  assert.equal(hidden.success, true);
  assert.equal(hidden.data.sidebar_visible, false);
  assert.equal(hidden.data.state.house_ui.sidebar_visible, false);
  assert.equal(hidden.data.status, 'active',
    'visibility must not deactivate or otherwise change participation');
  assert.equal(hidden.data.state.configuration.model, 'ollama/updated-model',
    'a combined profile update must preserve the UI preference and update model configuration');

  const after = api.listResidents();
  assert.equal(after.data.data[0].sidebar_visible, false,
    'the preference survives subsequent reads from House storage');
  assert.equal(after.data.data[0].state.configuration.model, 'ollama/updated-model');

  const shown = await api.updateResident('resident-a', { sidebar_visible: true });
  assert.equal(shown.success, true);
  assert.equal(api.listResidents().data.data[0].sidebar_visible, true);
  assert.equal(residents.get('resident-a').status, 'active');
});

test('sidebar visibility rejects non-boolean values', async () => {
  const { storage } = makeFixture();
  const api = new HouseAPI(storage);
  const result = await api.updateResident('resident-a', { sidebar_visible: 'false' });
  assert.equal(result.success, false);
  assert.match(result.error, /sidebar_visible must be a boolean/);
  assert.equal(storage.getResident('resident-a').state.house_ui, undefined);
});
