# Technology Decisions

**Status: MVP-focused stack; enterprise features deferred.**

## Overview

This document documents the technology decisions made for The House project, refined for MVP implementation. These decisions prioritize simplicity, local operation, and maintainability over enterprise scalability.

## MVP Principles

The following principles drive technology selection for the initial release:

- **Local-first**: No mandatory external services
- **Self-hosted**: Deployable on personal hardware
- **Simple**: Single database engine, no complex orchestration
- **Maintainable**: Code within reach of small development effort
- **Working first**: Functional system before advanced features

## Database Layer

### Decision: SQLite for MVP

**Decision**: Use SQLite as the sole database engine for MVP and early production.

**Rationale**:

- Zero-configuration, file-based storage
- Perfect for single-instance household operation
- Easy inspection and debugging with standard tools
- No database server to manage or backup separately
- Sufficient for small-scale household use (single user, few residents)

**Implementation**:

- Database file stored in configured data directory
- Backed up with the rest of the data directory
- Access controlled via filesystem permissions
- Use SQLCipher or similar for optional encryption

**Tradeoffs**:

- **Pros**: Simple development setup, no database server to manage, easy migration paths
- **Cons**: Not suitable for multi-instance deployments, concurrent write contention at scale

**When to reconsider**: If you need multiple server instances or high-concurrency write load, migrate to PostgreSQL. The schema will remain mostly compatible; only connection string changes.

## API Layer

### Decision: REST API with JSON:API Compliance

**Decision**: Implement REST API following JSON:API specification.

**Rationale**:

- JSON:API provides conventions for resource identification, relationships, and error handling
- Well-supported client libraries exist
- Easy to version and extend
- Compatible with standard HTTP caching

**Tradeoffs**:

- **Pros**: Familiar patterns, good tooling, caching support, version-friendly
- **Cons**: Less flexible than GraphQL for complex queries, multiple endpoints

**Alternative considered**: GraphQL - rejected due to:
- Additional complexity for initial MVP
- No compelling need for complex query composition
- REST is sufficient for CRUD operations

### API Endpoints Structure

```
/api/v1/residents
/api/v1/residents/{id}
/api/v1/rooms
/api/v1/rooms/{id}
/api/v1/rooms/{id}/members
/api/v1/memories
/api/v1/models
/api/v1/providers
/api/v1/admin/backup
/api/v1/admin/audit
```

## Real-time Communication

### Decision: WebSocket for Real-time Updates

**Decision**: Use WebSocket protocol for real-time client-server communication.

**Rationale**:

- Bidirectional, persistent connection
- Low latency for updates
- Standard protocol supported everywhere
- Simpler than WebRTC for server-client scenarios

**Tradeoffs**:

- **Pros**: Real-time updates, persistent connection, low overhead
- **Cons**: Connection management complexity, not ideal for P2P scenarios

**Alternative considered**: Server-Sent Events (SSE) - rejected due to:
- Unidirectional (server-to-client only)
- Connection pooling issues at scale

### WebSocket Endpoints

```
/ws/v1/subscribe/residents
/ws/v1/subscribe/rooms
/ws/v1/subscribe/messages
/ws/v1/subscribe/requests
```

## Model Provider Integration

### Decision: Provider-Adapter Pattern

**Decision**: Implement a provider adapter pattern for model integrations.

**Architecture**:

```
┌─────────────────┐
│   House Core    │
└────────┬────────┘
         │
    ┌────┴────┐
    │ Adapter │
    └────┬────┘
         │
┌────────┴────────┐
│  Provider API   │
└─────────────────┘
```

**Rationale**:

- Decouples House from specific providers
- Enables easy addition of new providers
- Abstracts provider differences (APIs, rate limits, capabilities)

**Adapter Interface**:

```typescript
interface ProviderAdapter {
  name: string;
  capabilities: ProviderCapabilities;
  completions(request: CompletionsRequest): AsyncGenerator<PartialResponse>;
  embeddings(request: EmbeddingsRequest): Promise<EmbeddingsResponse>;
  models(): Promise<ModelList>;
}
```

**Tradeoffs**:

- **Pros**: Provider-agnostic, extensible, clean separation of concerns
- **Cons**: Adapter development effort, potential performance overhead

### Supported Providers (Initial)

1. **OpenAI-compatible APIs**: LM Studio, vLLM, OpenAI API
   - HTTP API compatible with OpenAI's /chat/completions
   - Works with most local model servers

2. **Ollama**: Local model server
   - Direct integration via HTTP API
   - No wrapper needed (Ollama is OpenAI-compatible)

**Future Provider Support**:

- Anthropic (Claude)
- Google (Gemini)
- Local inference (llama.cpp, vLLM via different API)
- Self-hosted models

### MVP Model Runtime

The House manages model requests with explicit state transitions:

1. **CREATED**: Request received and validated
2. **QUEUEING**: Waiting for model availability
3. **LOADING**: Model not loaded; initializing
4. **READY**: Model loaded and ready
5. **GENERATING**: Tokens streaming
6. **COMPLETED**: All output produced
7. **FAILED**: Error occurred
8. **CANCELLED**: User/model cancellation

Each request has an ID and state, communicated to clients via WebSocket or polling.

## Authentication and Authorization

### Decision: API Keys + Basic Auth (MVP)

**Decision**: Support API keys for production, basic auth for simple local deployment.

**Authentication Methods**:

1. **API Keys**: Primary authentication for production
   - Generated per client/service
   - Scoped permissions (read, write, admin)
   - Revocable and rotatable

2. **Basic Auth**: For simple local deployments (MVP only)
   - Username `admin`, password from `HOUSE_ADMIN_PASSWORD` env var
   - Meant for localhost-only scenarios
   - Deprecate in favor of API keys for network deployments

**Authorization**: Simple policy-based access control

```
access = evaluate_policy(
  subject=resident.id,
  actor=is_admin,
  action=read,
  resource=resident.memory
)
```

**Tradeoffs**:

- **Pros**: Simple implementation, no OAuth complexity, works offline
- **Cons**: No refresh tokens, no OAuth ecosystem integration

### Future Authentication

Consider adding OAuth 2.0 or mutual TLS when:
- Multi-user deployments needed
- External authentication providers desired
- Enterprise security compliance required

## Storage and Persistence

### Decision: Filesystem-Based with Optional Encryption

**Decision**: Store data as files (SQLite database + config) with optional encryption.

**Implementation**:

1. **Database**: SQLite file in configured data directory
   - Protected by filesystem permissions
   - Backed up with data directory

2. **Config**: YAML files for configuration
   - Provider settings
   - Model definitions
   - Access policies

3. **Optional Encryption**: SQLCipher or similar
   - Encrypt SQLite database
   - Key from environment variable
   - Enabled by default for production use

**Tradeoffs**:

- **Pros**: Simple, transparent, no external dependencies
- **Cons**: Not suitable for distributed deployments

### Alternative considered**: External vaults - deferred
- AWS KMS, HashiCorp Vault, etc.
- Add complexity before proven need
- Can add later when multi-instance deployment needed

## Model and Tool Integration

### Decision: Explicit Capability Negotiation

**Decision**: Residents and tools must declare their capabilities.

**Capability Declarations**:

```json
{
  "capabilities": {
    "models": ["gpt-4", "claude-3"],
    "tools": ["web_search", "file_system"],
    "modalities": ["text", "images"],
    "context_size": 32768
  }
}
```

**Rationale**:

- Enables intelligent tool/model selection
- Prevents incompatible configurations
- Allows graceful degradation

## Configuration Management

### Decision: Environment Variables + Config Files

**Decision**: Use environment variables for secrets and config files for structure.

**Structure**:

```
.env              # Secrets (gitignored)
data/
  house.db        # SQLite database
config/
  providers.yaml  # Provider configurations
  models.yaml     # Model definitions
  policies.yaml   # Access policies
```

**Environment Variables**:

- `HOUSE_DATA_DIR` - Data directory path
- `HOUSE_ADMIN_PASSWORD` - Admin password for basic auth
- `HOUSE_ENCRYPTION_KEY` - Optional database encryption key
- `OLLAMA_BASE_URL` - Ollama server URL (if different from default)

**Config Files**:

- Provider settings
- Model definitions
- Access policies
- Room definitions

## Testing Strategy

### Decision: Multi-Layer Testing

**Testing Layers**:

1. **Unit Tests**: Individual functions and classes
2. **Integration Tests**: API endpoints and database interactions
3. **End-to-End Tests**: Full workflows through API
4. **Security Tests**: Audit logging verification

**Test Frameworks**:

- **Unit**: Jest (JavaScript)
- **Integration**: Supertest (HTTP API testing)
- **E2E**: Cypress or Playwright

## Deployment Strategy

### Decision: Containerized with Docker (No Kubernetes)

**Decision**: Package as Docker containers, with Docker Compose for local deployment.

**Containerization**:

- Single service per container
- Health check endpoints
- Graceful shutdown support
- Environment-based configuration

**Docker Compose**:

```yaml
version: '3.8'
services:
  house:
    image: house:latest
    ports:
      - "8000:8000"
    environment:
      - HOUSE_ADMIN_PASSWORD=yourpassword
      - OLLAMA_BASE_URL=http://host.docker.internal:11434
    volumes:
      - house-data:/data
volumes:
  house-data:
```

**Tradeoffs**:

- **Pros**: Portable, well-supported, simple for single instances
- **Cons**: No automatic scaling, not for multi-instance clusters

**Alternative considered**: Kubernetes - deferred
- Too complex for initial deployment
- Add when multi-instance deployment needed

## Logging and Observability

### Decision: Structured Logging

**Logging**:

- JSON structured logs to stdout
- Log levels: DEBUG, INFO, WARN, ERROR
- Correlation IDs for request tracing
- Sensitive data filtered

**Metrics** (MVP):

- Request counts and latencies
- Error rates
- Model loading status

**Alternative considered**: Plain text logging - rejected due to:
- Hard to parse
- No structured analysis

## Development Tools

### Decision: TypeScript for Backend

**Decision**: Use TypeScript for backend services.

**Rationale**:

- Type safety reduces bugs
- Better IDE support
- Self-documenting code
- Good ecosystem

## Security Considerations

### Decision: Defense in Depth (MVP)

**Security Layers**:

1. **Transport Security**: TLS 1.3 when deployed on network
2. **Authentication**: API keys or basic auth
3. **Authorization**: Policy-based access control
4. **Audit Logging**: All access decisions logged
5. **File Permissions**: Database file protected by filesystem
6. **Optional Encryption**: SQLCipher for database

### Security Tools

- **Static Analysis**: Semgrep
- **Dependency Scan**: npm audit / dependabot
- **Secret Detection**: git-secrets

## Conclusion

This document records the MVP-focused technology decisions for The House project. Each decision prioritizes:

1. Simplicity over feature completeness
2. Local operation over cloud dependency
3. Maintainability over enterprise features
4. Working first over perfect later

Decisions should be revisited as the project matures and new requirements emerge. The goal is a working House on local hardware, not a theoretical enterprise platform.
