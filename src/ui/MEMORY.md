# UI Memory

This file stores persistent memory for the UI implementation.

## Files

- `client.js` - Client-side JavaScript for UI functionality

## API Integration

The UI uses the following API endpoints:

### Residents
- `GET /api/v1/residents` - List all residents
- `POST /api/v1/residents` - Create a new resident
- `GET /api/v1/residents/{id}` - Get a specific resident
- `PATCH /api/v1/residents/{id}` - Update a resident
- `DELETE /api/v1/residents/{id}` - Delete a resident

### Conversations
- `GET /api/v1/residents/{id}/conversations` - List conversations for a resident
- `POST /api/v1/residents/{id}/conversations` - Create a new conversation

### Messages
- `GET /api/v1/conversations/{id}/messages` - Get conversation messages
- `POST /api/v1/conversations/{id}/messages` - Send a message

## UI Components

### Sidebar
- Resident list with click-to-select
- Add resident button opens modal

### Chat Area
- Message display with role-based styling
- System messages for notifications
- Auto-scroll to latest message

### Input Area
- Textarea with auto-resize
- Enter to send, Shift+Enter for new line
- Send button for explicit submission

### Modal
- Name input
- System prompt textarea
- Cancel and save buttons

## State Management

```javascript
let residents = [];
let conversations = [];
let selectedResidentId = null;
let activeConversationId = null;
```

## Error Handling

- Network errors show system messages in chat
- Form validation prevents empty resident creation
- Loading states during API calls
