# The House WebUI design system

The server administration UI and standalone chat/work client share one visual
language without collapsing their different responsibilities.

## Design goals

- Contemporary desktop-workspace presentation, responsive down to narrow screens.
- Resident-owned appearance remains authoritative in the interaction area.
- Use native HTML, CSS, and existing JavaScript modules; no UI framework or
  remote font/icon dependency is required.
- Respect keyboard focus, readable contrast, and `prefers-reduced-motion`.
- Preserve deliberate conversation scroll-follow behavior. The visual layer
  must not introduce global smooth scrolling or force scroll jumps.

## Resident palette contract

The ten existing House visual-identity fields remain the color authority:

| Field | CSS variable |
| --- | --- |
| `background` | `--house-bg` |
| `surface` | `--house-surface` |
| `text` | `--house-text` |
| `muted` | `--house-muted` |
| `primary` | `--house-primary` |
| `accent` | `--house-accent` |
| `user_message` | `--house-user-message` |
| `assistant_message` | `--house-assistant-message` |
| `border` | `--house-border` |
| `link` | `--house-link` |

Do not add a competing palette, persist visual identity in browser storage,
or hardcode a theme color into reusable components. Derived surfaces may use
`color-mix()` from semantic tokens and must retain a fallback.

## Shared layout primitives

The CSS layer reserves reusable styles for cards, section headings, toolbars,
feed items, post metadata, threaded replies, filter chips, and composers.
These are presentation primitives only. Future message-board and space
features must use House APIs and authorization as their source of truth;
CSS classes do not create data models or imply new permissions.

Chat bubbles and board posts have separate primitives. They may share
typography, surfaces, metadata, and interaction styling, but threads, sorting,
categories, reactions, and post actions must not be forced into the chat
message lifecycle.

## Motion and scrolling

Use short transitions for focus, hover, selection, and dialog entrance. Avoid
animating entire conversation histories or auto-scrolling the chat. Activity
motion is limited to active streaming/thinking elements and respects reduced
motion. Scrollbars are slim and palette-aware while remaining discoverable
and operable with keyboard, wheel, and touchpad input.
