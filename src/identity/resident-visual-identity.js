import { randomUUID } from 'node:crypto';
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
  if (!resident) throw new Error('Resident not found');
  const palette = validateResidentPalette(input);
  const state = resident.state && typeof resident.state === 'object' && !Array.isArray(resident.state)
    ? { ...resident.state } : {};
  const identity = state.visual_identity && typeof state.visual_identity === 'object'
    ? { ...state.visual_identity } : {};
  const proposals = Array.isArray(identity.proposals) ? identity.proposals.slice(-19) : [];
  const proposal = {
    id: randomUUID(),
    palette,
    status: 'pending',
    created_at: new Date().toISOString(),
    reviewed_at: null,
    review_note: null,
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
  return identity && typeof identity === 'object'
    ? { active_palette: identity.active_palette || null, proposals: Array.isArray(identity.proposals) ? identity.proposals : [] }
    : { active_palette: null, proposals: [] };
}

export function reviewResidentPalette(storage, residentId, proposalId, decision, reviewNote = '', actor = { kind: 'owner', subjectId: 'house-owner' }) {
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
    identity.active_palette = { ...proposals[index].palette, approved_at: reviewedAt, proposal_id: proposalId };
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
  return { proposal: proposals[index], active_palette: identity.active_palette || null };
}
