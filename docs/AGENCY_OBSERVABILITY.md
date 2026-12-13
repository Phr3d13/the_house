# Agency Session Observability

House keeps autonomy and dreaming records resident-scoped and separate from ordinary chat.

## Resident inspection capabilities

- `house_list_autonomy_sessions` lists recent turns from the resident's private `kind=autonomy` conversation. Each result is a durable House turn with status, timestamps, wake reason, and a bounded prompt preview.
- `house_read_autonomy_session` reads the exact initiating prompt, final assistant message, and sanitized durable tool-call outcomes for one turn. It accepts a turn ID only when that turn belongs to the requesting resident and an autonomy conversation; tool arguments and raw results are not exposed.
- `house_list_dreaming_sessions` lists recorded manual and scheduled reflection runs, including status, trigger, experience count, memory count, and event count.
- `house_read_dreaming_session` reads the lifecycle events recorded for one reflection run.

These are read-only capabilities. They do not start, resume, cancel, or modify autonomy or dreaming work.

## Sources of truth and limitations

Autonomy session content remains in House conversations and durable conversation turns. The inspector reads those records; it does not copy the transcript into a second store.

Dreaming lifecycle records remain in House agency activity. New runs receive a stable run ID shared by their started and terminal activity events. Older activity written before run IDs existed remains visible as individual legacy events rather than being guessed into sessions.

Results are bounded:
- Autonomy listing scans at most 200 internal conversations, up to 200 messages per conversation, and returns at most 50 sessions.
- Dreaming listing and reading inspect at most the 1,000 most recent agency activity records for the resident and return at most 100 sessions.
- A truncated result is explicitly marked. A missing result outside these bounds is not proof that a session never occurred.

The current dreaming record captures lifecycle/outcome metadata and reflection errors, not the full private model prompt/response for every reflection batch. It does not expose hidden reasoning. The durable source experiences and any memories actually saved remain available through the existing experience and memory tools.

All access is bound to the requesting resident's House principal and checked again at execution time. No provider-specific runtime session IDs are exposed.
