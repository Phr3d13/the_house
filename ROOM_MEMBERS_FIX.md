# Room Members Route Fix

## Problem
The `GET /api/v1/rooms/{id}/members` endpoint was returning "Room not found" error, even when the room existed.

## Root Cause
Route ordering issue in `src/server.js`. The generic `rooms/` route was matching before the specific `rooms/{id}/members` route.

In `src/server.js` line 376 (original), the route check was:
```javascript
if (path.startsWith('rooms/')) {
  const id = path.substring(6); // Extract ID (length of 'rooms/')
  if (method === 'GET') {
    return { statusCode: 200, body: this.api.getRoom(id) };
  }
}
```

This would match `rooms/01a23b19-1251-777d-8a4a-4e715de24b43/members` with ID = `01a23b19-1251-777d-8a4a-4e715de24b43/members` (including `/members`).

## Solution
Reordered routes in `src/server.js`:
1. Moved specific routes (`residents/{id}/join-room`, `residents/{id}/leave-room`, `rooms/{id}/members`) BEFORE the generic `rooms/` route
2. Removed debug logging statements

## Changes Made
- `src/server.js`: Reordered route handlers to check specific routes before generic ones

## Testing
After fix, `GET /api/v1/rooms/{id}/members` correctly returns room members list.
