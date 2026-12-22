import { randomUUID } from 'node:crypto';

function markNotExecuted(error) {
  if (error && typeof error === 'object') error.not_executed = true;
  return error;
}
/**
 * Resident visual identity palettes.
 *
 * Proposals are resident-authored, House-owned state. A proposal never changes
 * the active theme until an authorized human reviewer explicitly approves it.
 */
const COLOR_FIELDS = Object.freeze([
  'primary', 'accent', 'background', 'surface', 'text', 'muted',
  'user_message', 'assistant_message', 'border', 'link',
]);
const HEX = /^#[0-9a-fA-F]{6}$/;

function luminance(hex) {
  const rgb = hex.slice(1).match(/.{2}/g).map(value => parseInt(value, 16) / 255)
    .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

export function contrastRatio(a, b) {
  const values = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (values[0] + 0.05) / (values[1] + 0.05);
}

export function validateResidentPalette(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Palette must be an object');
  const allowed = new Set(['name', 'rationale', ...COLOR_FIELDS]);
  const unknown = Object.keys(input).filter(key => !allowed.has(key));
  if (unknown.length) throw new Error(`Unsupported palette field: ${unknown[0]}`);
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 80) {
    throw new Error('Palette name must contain 1 to 80 characters');
  }
  if (typeof input.rationale !== 'string' || !input.rationale.trim() || input.rationale.length > 2000) {
    throw new Error('Palette rationale must contain 1 to 2000 characters');
  }
  const colors = {};
  for (const field of COLOR_FIELDS) {
    if (typeof input[field] !== 'string' || !HEX.test(input[field])) {
      throw new Error(`${field} must be a six-digit hex color such as #263447`);
    }
    colors[field] = input[field].toLowerCase();
  }
  const checks = [
    ['text', 'background', 4.5],
    ['text', 'surface', 4.5],
    ['text', 'user_message', 4.5],
    ['text', 'assistant_message', 4.5],
    ['muted', 'background', 3],
    ['link', 'background', 3],
    ['primary', 'background', 3],
    ['accent', 'background', 3],
  ];
  for (const [foreground, background, minimum] of checks) {
    const ratio = contrastRatio(colors[foreground], colors[background]);
    if (ratio < minimum) throw new Error(`${foreground} against ${background} has contrast ${ratio.toFixed(2)}:1; minimum is ${minimum}:1`);
  }
  return { name: input.name.trim(), rationale: input.rationale.trim(), ...colors };
}

export function proposeResidentPalette(storage, residentId, input) {
  const resident = storage.getResident(residentId);
  if (!resident) throw markNotExecuted(new Error('Resident not found'));
  let palette;
  try { palette = validateResidentPalette(input); }
  catch (error) { throw markNotExecuted(error); }
  const state = resident.state && typeof resident.state === 'object' && !Array.isArray(resident.state)
    ? { ...resident.state } : {};
  const identity = state.visual_identity && typeof state.visual_identity === 'object'
    ? { ...state.visual_identity } : {};
  const proposals = Array.isArray(identity.proposals) ? identity.proposals.slice() : [];
  const existingPending = proposals.find(item => item?.status === 'pending' &&
    JSON.stringify(item.palette) === JSON.stringify(palette));
  if (existingPending) return existingPending;
  const proposal = {
    id: randomUUID(), palette, status: 'pending',
    created_at: new Date().toISOString(), reviewed_at: null, review_note: null,
  };
  proposals.push(proposal);
  identity.proposals = proposals;
  identity.last_theme_proposal = proposal.id;
  state.visual_identity = identity;
  storage.updateResident(residentId, { state });
  storage.addAgencyActivity?.({
    resident_id: residentId, activity_type: 'decision', status: 'proposed',
    summary: `Resident proposed visual identity palette: ${palette.name}`,
    details: { proposal_id: proposal.id, palette_name: palette.name, source: 'resident-authored' },
  });
  return proposal;
}

export function getResidentVisualIdentity(storage, residentId) {
  const resident = storage.getResident(residentId);
  if (!resident) return null;
  const identity = resident.state?.visual_identity;
  if (!identity || typeof identity !== 'object') return { active_palette: null, proposals: [], palette_library: [] };
  const proposals = Array.isArray(identity.proposals) ? identity.proposals : [];
  const paletteLibrary = Array.isArray(identity.palette_library)
    ? identity.palette_library
    : proposals.filter(item => item?.status === 'approved' && item.palette).map(item => ({
        id: item.id, proposal_id: item.id, palette: item.palette,
        created_at: item.created_at || null, approved_at: item.reviewed_at || null,
        created_by: { kind: 'resident', id: residentId }, approved_by: null, favorite: false,
      }));
  return { active_palette: identity.active_palette || null, proposals, palette_library: paletteLibrary };
}

export function activateResidentPalette(storage, residentId, paletteId) {
  const resident = storage.getResident(residentId);
  if (!resident) throw new Error('Resident not found');
  const state = resident.state && typeof resident.state === 'object' && !Array.isArray(resident.state) ? { ...resident.state } : {};
  const identity = state.visual_identity && typeof state.visual_identity === 'object' ? { ...state.visual_identity } : {};
  const library = getResidentVisualIdentity(storage, residentId).palette_library;
  const entry = library.find(item => item.id === paletteId || item.proposal_id === paletteId);
  if (!entry?.palette) throw new Error('Palette library entry not found');
  identity.palette_library = library;
  identity.active_palette = { ...entry.palette,
    approved_at: entry.approved_at || entry.created_at || new Date().toISOString(),
    proposal_id: entry.proposal_id || null, library_palette_id: entry.id };
  state.visual_identity = identity;
  storage.updateResident(residentId, { state });
  return { active_palette: identity.active_palette, palette_library: library };
}

export function setResidentPaletteFavorite(storage, residentId, paletteId, favorite) {
  if (typeof favorite !== 'boolean') throw new Error('Favorite state must be true or false');
  const resident = storage.getResident(residentId);
  if (!resident) throw new Error('Resident not found');
  const state = resident.state && typeof resident.state === 'object' && !Array.isArray(resident.state) ? { ...resident.state } : {};
  const identity = state.visual_identity && typeof state.visual_identity === 'object' ? { ...state.visual_identity } : {};
  const library = getResidentVisualIdentity(storage, residentId).palette_library.slice();
  const index = library.findIndex(item => item.id === paletteId || item.proposal_id === paletteId);
  if (index < 0) throw new Error('Palette library entry not found');
  library[index] = { ...library[index], favorite };
  identity.palette_library = library;
  state.visual_identity = identity;
  storage.updateResident(residentId, { state });
  return { palette_library: library, entry: library[index] };
}

export function duplicateResidentPalette(storage, residentId, paletteId, requestedName = '', actor = { kind: 'owner', subjectId: 'house-owner' }) {
  const resident = storage.getResident(residentId);
  if (!resident) throw new Error('Resident not found');
  const state = resident.state && typeof resident.state === 'object' && !Array.isArray(resident.state) ? { ...resident.state } : {};
  const identity = state.visual_identity && typeof state.visual_identity === 'object' ? { ...state.visual_identity } : {};
  const library = getResidentVisualIdentity(storage, residentId).palette_library.slice();
  const source = library.find(item => item.id === paletteId || item.proposal_id === paletteId);
  if (!source?.palette) throw new Error('Palette library entry not found');
  const defaultName = `Copy of ${source.palette.name || 'Palette'}`.slice(0, 80);
  const name = requestedName.trim() || defaultName;
  if (!name || name.length > 80) throw new Error('Duplicate palette name must contain 1 to 80 characters');
  const entry = { id: randomUUID(), palette: { ...source.palette, name }, source_palette_id: source.id,
    created_at: new Date().toISOString(),
    created_by: { kind: actor?.kind === 'user' ? 'user' : 'owner',
      id: typeof actor?.subjectId === 'string' ? actor.subjectId : null },
    approved_at: source.approved_at || source.created_at || null,
    approved_by: source.approved_by || null, favorite: false };
  library.push(entry);
  identity.palette_library = library;
  state.visual_identity = identity;
  storage.updateResident(residentId, { state });
  return { entry, palette_library: library };
}

export function updateResidentPalette(storage, residentId, paletteId, input) {
  const resident = storage.getResident(residentId);
  if (!resident) throw new Error('Resident not found');
  const palette = validateResidentPalette(input);
  const state = resident.state && typeof resident.state === 'object' && !Array.isArray(resident.state) ? { ...resident.state } : {};
  const identity = state.visual_identity && typeof state.visual_identity === 'object' ? { ...state.visual_identity } : {};
  const library = getResidentVisualIdentity(storage, residentId).palette_library.slice();
  const index = library.findIndex(item => item.id === paletteId || item.proposal_id === paletteId);
  if (index < 0) throw new Error('Palette library entry not found');
  library[index] = { ...library[index], palette, updated_at: new Date().toISOString() };
  identity.palette_library = library;
  state.visual_identity = identity;
  storage.updateResident(residentId, { state });
  return { entry: library[index], palette_library: library };
}

export function reviewResidentPalette(storage, residentId, proposalId, decision, reviewNote = '', actor = { kind: 'owner', subjectId: 'house-owner' }, options = {}) {
  if (!['approved', 'rejected'].includes(decision)) throw new Error('Decision must be approved or rejected');
  if (typeof reviewNote !== 'string' || reviewNote.length > 1000) throw new Error('Review note must be no longer than 1000 characters');
  const resident = storage.getResident(residentId);
  if (!resident) throw new Error('Resident not found');
  const state = resident.state && typeof resident.state === 'object' && !Array.isArray(resident.state)
    ? { ...resident.state } : {};
  const identity = state.visual_identity && typeof state.visual_identity === 'object'
    ? { ...state.visual_identity } : {};
  const proposals = Array.isArray(identity.proposals) ? identity.proposals.slice() : [];
  const index = proposals.findIndex(item => item.id === proposalId);
  if (index < 0) throw new Error('Palette proposal not found');
  if (proposals[index].status !== 'pending') throw new Error('Only pending palette proposals can be reviewed');
  const reviewedAt = new Date().toISOString();
  proposals[index] = { ...proposals[index], status: decision, reviewed_at: reviewedAt, review_note: reviewNote.trim() || null };
  identity.proposals = proposals;
  if (decision === 'approved') {
    // Merge the legacy approved-proposal projection before persisting a modern
    // library array, so existing approved palettes are never hidden by migration.
    const library = getResidentVisualIdentity(storage, residentId).palette_library.slice();
    const existingIndex = library.findIndex(item => item.proposal_id === proposalId);
    const entry = {
      id: existingIndex >= 0 ? library[existingIndex].id : randomUUID(),
      proposal_id: proposalId, palette: proposals[index].palette,
      created_at: proposals[index].created_at || reviewedAt, approved_at: reviewedAt,
      created_by: { kind: 'resident', id: residentId },
      approved_by: { kind: actor?.kind === 'user' ? 'user' : 'owner',
        id: typeof actor?.subjectId === 'string' ? actor.subjectId : null },
      favorite: existingIndex >= 0 ? library[existingIndex].favorite === true : false,
    };
    if (existingIndex >= 0) library[existingIndex] = entry;
    else library.push(entry);
    identity.palette_library = library;
    if (options.activate !== false) {
      identity.active_palette = { ...proposals[index].palette, approved_at: reviewedAt,
        proposal_id: proposalId, library_palette_id: entry.id };
    }
  }
  state.visual_identity = identity;
  storage.updateResident(residentId, { state });
  const reviewerKind = actor?.kind === 'user' ? 'user' : 'owner';
  const reviewerLabel = reviewerKind === 'user' ? 'House user' : 'Owner';
  storage.addAgencyActivity?.({
    resident_id: residentId, activity_type: 'decision', status: decision,
    summary: `${reviewerLabel} ${decision} resident palette: ${proposals[index].palette.name}`,
    details: {
      proposal_id: proposalId,
      palette_name: proposals[index].palette.name,
      actor: reviewerKind === 'user' ? 'house-user' : 'house-owner',
      actor_id: typeof actor?.subjectId === 'string' ? actor.subjectId : null,
    },
  });
  return { proposal: proposals[index], active_palette: identity.active_palette || null,
    palette_library: Array.isArray(identity.palette_library) ? identity.palette_library : [] };
}
