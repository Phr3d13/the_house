/**
 * Owner-facing Directory Access Manager.
 * All filesystem validation and authorization remains server-side.
 */
export function mountDirectoryAccessManager({
  button,
  modal,
  apiFetch,
  apiBaseUrl,
  getAccessRole = () => null,
}) {
  if (!button || !modal || typeof apiFetch !== 'function') return null;

  const list = modal.querySelector('#directoryAccessManagerList');
  const status = modal.querySelector('#directoryAccessManagerStatus');
  const closeButton = modal.querySelector('#closeDirectoryAccessManagerBtn');
  const createForm = modal.querySelector('#directoryAccessCreateForm');
  const nameInput = modal.querySelector('#directoryAccessName');
  const pathInput = modal.querySelector('#directoryAccessPath');
  let currentData = { directories: [], residents: [] };
  let busy = false;

  function node(tag, className, text) {
    const value = document.createElement(tag);
    if (className) value.className = className;
    if (text !== undefined) value.textContent = text;
    return value;
  }

  function setStatus(message) {
    if (status) status.textContent = message;
  }

  async function request(endpoint, options = {}) {
    const init = {
      method: options.method || 'GET',
      cache: 'no-store',
      headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    };
    const response = await apiFetch(apiBaseUrl + '/directory-access' + endpoint, init);
    let result;
    try {
      result = await response.json();
    } catch {
      throw new Error('House returned an unreadable Directory Access response.');
    }
    if (!response.ok || result?.success !== true) {
      throw new Error(result?.error || 'Directory Access request failed.');
    }
    return result.data;
  }

  function renderEmpty(message) {
    if (!list) return;
    list.replaceChildren(node('p', 'resident-editor-section-description', message));
  }

  function render() {
    if (!list) return;
    list.replaceChildren();
    const directories = Array.isArray(currentData.directories) ? currentData.directories : [];
    const residents = Array.isArray(currentData.residents) ? currentData.residents : [];
    if (!directories.length) {
      renderEmpty('No shared directories are registered yet. Add an absolute path on the House host above.');
      return;
    }

    for (const directory of directories) {
      const card = node('section', 'resident-manager-card');
      const header = node('div', 'resident-manager-card-header');
      const titleGroup = node('div', 'resident-manager-card-title-group');
      const title = node('div', 'resident-manager-card-title', directory.name || 'Unnamed directory');
      const path = node('div', 'resident-manager-card-meta', directory.canonical_path || '');
      const source = directory.source === 'legacy_workspace' ? 'Existing workspace' : 'Owner-managed';
      const state = directory.active ? 'Active' : 'Disabled';
      const meta = node('div', 'resident-manager-card-meta', source + ' · ' + state);
      titleGroup.append(title, path, meta);
      header.append(titleGroup);

      const actions = node('div', 'resident-manager-actions');
      const activeButton = node('button', 'btn btn-secondary', directory.active ? 'Disable share' : 'Enable share');
      activeButton.type = 'button';
      activeButton.disabled = busy;
      activeButton.addEventListener('click', async () => {
        await mutate(async () => {
          await request('/directories/' + encodeURIComponent(directory.id), {
            method: 'PATCH',
            body: { active: !directory.active },
          });
        }, directory.active ? 'Directory share disabled.' : 'Directory share enabled.');
      });
      actions.append(activeButton);
      if (directory.source !== 'legacy_workspace') {
        const deleteButton = node('button', 'btn btn-secondary', 'Remove share');
        deleteButton.type = 'button';
        deleteButton.disabled = busy;
        deleteButton.addEventListener('click', async () => {
          if (deleteButton.dataset.confirm !== 'true') {
            deleteButton.dataset.confirm = 'true';
            deleteButton.textContent = 'Confirm remove';
            setStatus('Click “Confirm remove” to revoke this share and all its resident grants. Files on disk will not be deleted.');
            return;
          }
          await mutate(async () => {
            await request('/directories/' + encodeURIComponent(directory.id), { method: 'DELETE' });
          }, 'Directory share removed. The files on disk were not changed.');
        });
        actions.append(deleteButton);
      }
      card.append(header, actions);

      const accessSection = node('div', 'resident-manager-prompt');
      const accessHeading = node('strong', '', 'Resident access');
      const accessNote = node('p', 'resident-editor-section-description',
        'No access is granted unless a permission is selected. Read/write grants folder access, but approval depends on the writing capability: general workspace writes require one-use owner approval per invocation; the Markdown-only writer does not.');
      accessSection.append(accessHeading, accessNote);

      const grants = Array.isArray(directory.grants) ? directory.grants : [];
      for (const resident of residents) {
        const grant = grants.find(item => item.resident_id === resident.id);
        const row = node('div', 'directory-access-grant-row');
        const identity = node('span', 'resident-manager-detail-value',
          (resident.name || 'Unnamed resident') + (resident.status === 'deactivated' ? ' · Deactivated' : ''));
        const select = node('select', 'form-input');
        select.setAttribute('aria-label', 'Access for ' + (resident.name || resident.id));
        for (const [value, label] of [
          ['none', 'No access'],
          ['read', 'Read'],
          ['read_write', 'Read & write (approval required)'],
        ]) {
          const option = node('option', '', label);
          option.value = value;
          select.append(option);
        }
        select.value = grant?.permission || 'none';
        select.disabled = busy;
        select.addEventListener('change', async () => {
          const permission = select.value;
          select.disabled = true;
          await mutate(async () => {
            await request('/directories/' + encodeURIComponent(directory.id) +
              '/grants/' + encodeURIComponent(resident.id), {
                method: 'PUT',
                body: { permission },
              });
          }, 'Access updated for ' + (resident.name || 'resident') + '.');
        });
        row.append(identity, select);
        accessSection.append(row);
      }

      if (!residents.length) {
        accessSection.append(node('p', 'resident-editor-section-description', 'Create a resident before assigning directory access.'));
      }
      card.appendChild(accessSection);
      list.appendChild(card);
    }
  }

  async function load() {
    if (getAccessRole() !== 'owner') return;
    setStatus('Loading registered directories and resident grants…');
    try {
      currentData = await request('');
      render();
      const directories = currentData.directories || [];
      setStatus(directories.length + ' shared director' + (directories.length === 1 ? 'y' : 'ies') +
        ' · ' + (currentData.residents || []).length + ' resident(s)');
    } catch (error) {
      renderEmpty('Directory Access could not be loaded.');
      setStatus('Load failed: ' + error.message);
    }
  }

  async function mutate(operation, successMessage) {
    if (busy) return;
    busy = true;
    setStatus('Saving Directory Access changes…');
    try {
      await operation();
      await load();
      if (successMessage) setStatus(successMessage);
    } catch (error) {
      await load();
      setStatus('Change failed: ' + error.message);
    } finally {
      busy = false;
      render();
    }
  }

  async function open() {
    if (getAccessRole() !== 'owner') return;
    modal.classList.remove('hidden');
    await load();
  }

  function close() {
    modal.classList.add('hidden');
  }

  button.addEventListener('click', () => { void open(); });
  closeButton?.addEventListener('click', close);
  modal.addEventListener('click', event => {
    if (event.target === modal) close();
  });
  createForm?.addEventListener('submit', async event => {
    event.preventDefault();
    if (getAccessRole() !== 'owner' || busy) return;
    const name = nameInput?.value?.trim() || '';
    const directoryPath = pathInput?.value?.trim() || '';
    if (!name || !directoryPath) {
      setStatus('Enter both a display name and an absolute path on the House host.');
      return;
    }
    await mutate(async () => {
      await request('/directories', {
        method: 'POST',
        body: { name, path: directoryPath },
      });
      createForm.reset();
    }, 'Shared directory registered.');
  });

  return Object.freeze({ open, close, refresh: load });
}
