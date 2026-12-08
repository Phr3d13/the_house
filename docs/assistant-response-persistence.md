# Assistant Response Persistence

## Summary
The fix for saving assistant responses to the database was completed on 2026-12-08.

## Changes Made
1. Modified `src/resident/index.js` to:
   - Only save assistant responses to the database (user messages are already saved by the API)
   - Handle responses as arrays from `runtime.generateResponse`
   - Validate content before saving to DB
   - Add debug logging

2. Updated `src/client/index.html` to:
   - Poll for assistant responses from `conversation_responses` array

## Testing
- Assistant responses are now saved to `conversation_messages` table with `role="assistant"`
- Client can retrieve responses via `/responses` endpoint
- Database contains both user and assistant messages

## Key Files
- `src/resident/index.js` - Process queue and save to DB
- `src/client/index.html` - Poll for responses
