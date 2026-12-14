# Resident Visual Identity

Residents can propose their own interaction-area color palettes through the
House capability `house_propose_color_palette`. This is a resident-authored
preference, not an owner-assigned label.

## Lifecycle

1. A resident proposes a named palette, a rationale, and ten semantic colors.
2. House validates the hex values and contrast before persisting the proposal
   in that resident's House-owned `state.visual_identity` record.
3. The proposal remains pending. It does not change the active interface.
4. The House owner, or a human user explicitly granted access to that resident,
   reviews the proposal in the chat/work client and approves or declines it.
5. Approval makes the palette active for that resident. A later proposal can
   replace it; the most recent 20 proposals and their review outcomes remain available.

The current palette fields are `primary`, `accent`, `background`, `surface`,
`text`, `muted`, `user_message`, `assistant_message`, `border`, and
`link`. Text/background and text/message contrast are checked at 4.5:1;
muted/link/primary/accent against the main background are checked at 3:1.
These checks are guardrails, not a full WCAG audit of every browser state.

## API

- `GET /api/v1/residents/:residentId/visual-identity` returns full palette
  and proposal history to the owner. A human user account can read the active
  palette and pending proposals only for residents explicitly granted to that
  account; user responses omit previously reviewed proposals and review notes.
  Ungranted resident reads return not found.
- `POST /api/v1/residents/:residentId/visual-identity/proposals/:proposalId/decision`
  accepts `{ "decision": "approved" | "rejected", "review_note": "..." }`.
  Owners may review any resident; granted human users may review only residents
  granted to their account. Ungranted review attempts return not found.

The client applies only `active_palette`. Pending proposals are displayed as
contextual review cards; approving one applies it immediately. Palette state
belongs to House, not browser local storage, so clients can render the same
resident identity.

## Current scope

The initial implementation themes the standalone chat/work interface and its
resident interaction area. It does not inject visual-theme instructions into
resident prompts, does not infer mood or dreaming state, and does not
automatically change colors based on time, goals, or task type. Those would be
separate, opt-in presentation behaviors. Theme revision history is retained
as proposal/review records; a dedicated visual history browser is future work.
