# Resident Reading Room HTTP API

Status: implemented backend contract. The standalone Client Reading Room interface remains a separate UI slice.

## Authentication and authorization

The resident-scoped routes below accept either (a) an authenticated human House user with a current resident access grant, or (b) the linked `house-owner` participant for the limited catalog/text GET surface described below. A resident ID in the path selects the target resident; it does not create or impersonate a resident principal. The separate participant chooser route is `GET /api/v1/participant/reading-room/residents`.

For ordinary human House users, House checks both permissions on every request:

1. The authenticated human user currently has a House-granted access record for that resident.
2. The resident currently has the explicitly owner-granted `house_library_reader` capability enabled.

The linked `house-owner` participant uses a separate, narrower path. It may browse catalog metadata and read book text only for active residents whose `house_library_reader` capability is enabled. That capability is the explicit Library-sharing signal; it does not grant resident-home, work, conversation, or other resident data access. The participant chooser returns only resident IDs and names for eligible Libraries.

The linked owner participant cannot read or change a resident's private reading progress or bookmarks. Requests to those state routes through the participant principal are denied; the owner Admin principal alone remains denied from all Reader routes. A linked owner participant is never converted into an ordinary managed user and does not receive a resident-home access grant. A social contact, role appointment, office membership, librarian role, or another resident's grant does not substitute for the required Library-reader capability. Revoking that capability takes effect on the next request.

All returned catalog items omit host paths and internal cover-cache identifiers. Source text is marked `untrusted_library_text`; clients must display it as content, never execute or interpret it as markup.

## Routes

The common prefix is `/api/v1/residents/{residentId}/reading-room`.

| Method and path | Purpose |
| --- | --- |
| `GET /` | Browse the resident-visible catalog and shelves. Query: `limit`, `offset`. |
| `GET /search?q={term}` | Search current catalog items. Query: `q`, `limit`, `offset`. |
| `GET /items/{itemId}/chapters` | Read EPUB (including owner-converted MOBI) chapter navigation. |
| `GET /items/{itemId}/content` | Read a bounded text chunk. Query: `offset`, `limit`. |
| `GET /items/{itemId}/cover` | Retrieve a supported EPUB cover as a private JPEG/PNG response with ETag support. |
| `GET /progress` | List this resident's reading progress. Query: `limit`, `offset`. |
| `GET /progress?item_id={itemId}` | Retrieve progress for one item. |
| `PUT /progress` | Save progress. JSON body: `{ "item_id": "...", "position": 123 }`. |
| `GET /bookmarks` | List this resident's bookmarks. Optional query: `item_id`, `limit`, `offset`. |
| `POST /items/{itemId}/bookmarks` | Create a bookmark. JSON body: `{ "position": 123, "label": "..." }`. |
| `DELETE /bookmarks/{bookmarkId}` | Delete one of this resident's bookmarks. |

Positions and content offsets use Unicode code points, not UTF-16 code units. Reader chunks are bounded by the service's existing per-request size limits. Reading progress and bookmarks remain keyed to the resident and are not exposed through Librarian catalog or curation views.

## Expected authorization and failure responses

- `401`: no valid human-user authentication was supplied.
- `403`: caller is an owner/admin or other non-human principal, lacks the target resident grant, or the resident reader capability is disabled.
- `404`: catalog item, chapter/cover resource, or bookmark target is unavailable.
- `409`: Library is not configured, the source changed, or a conflicting scan/source operation is in progress.
- `413`: text or EPUB exceeds supported reader limits.
- `415`: the inventoried format is not currently readable.
- `422`: EPUB package or cover content is invalid.

The resident Reading Room route intentionally does not accept a resident ID in request bodies as an actor identity. House derives the resident scope from the path only after validating the caller's own identity and current grants.
