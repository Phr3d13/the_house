# Technology Decisions

**Status: recommendations with tradeoff analysis.**

## Overview

This document documents the technology decisions made for The House project, including alternatives considered and tradeoffs evaluated. These decisions are informed by the principles of local-first operation, model-agnosticism, and privacy-respecting architecture.

## Database Layer

### Decision: SQLite for Development, PostgreSQL for Production

**Decision**: Use SQLite for local development and PostgreSQL for production deployments.

**Rationale**:

- **SQLite**: Zero-configuration, file-based, perfect for single-instance development and testing. Allows easy inspection and debugging.
- **PostgreSQL**: Production-grade, supports concurrent access, robust backup tools, transaction support, and mature ecosystem.

**Tradeoffs**:

- **Pros**: Simple development setup, no database server to manage locally, easy migration paths
- **Cons**: Requires migration strategy for production, dual-storage architecture adds complexity

**Implementation approach**:

1. Use SQLite during development with `SQLITE_DB=path/to/db.sqlite`
2. Use PostgreSQL in production with `POSTGRES_URL=postgresql://user:pass@host:5432/db`
3. Provide migration scripts that work with both engines
4. Use an ORM (like Prisma or TypeORM) to abstract database differences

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
/ws/v1/subscribe/state-changes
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
  authenticate(credentials: Credentials): Promise<AuthProvider>;
  completions(request: CompletionsRequest): Promise<CompletionsResponse>;
  embeddings(request: EmbeddingsRequest): Promise<EmbeddingsResponse>;
  models(): Promise<ModelList>;
  rateLimit(): RateLimitInfo;
}
```

**Tradeoffs**:

- **Pros**: Provider-agnostic, extensible, clean separation of concerns
- **Cons**: Adapter development effort, potential performance overhead

### Supported Providers (Initial)

1. **OpenAI API**: GPT models via API
2. **OpenAI-compatible APIs**: LM Studio, vLLM, etc.
3. **Local models**: Ollama (via HTTP API)
4. **Hugging Face**: Inference endpoints

### Future Provider Support

- Anthropic (Claude)
- Google (Gemini)
- Local inference (llama.cpp, vLLM)
- Self-hosted models

## Authentication and Authorization

### Decision: OAuth 2.0 + API Keys + Mutual TLS

**Decision**: Support multiple authentication mechanisms based on use case.

**Authentication Methods**:

1. **OAuth 2.0**: For user-facing applications
   - Authorization Code flow
   - PKCE for mobile/desktop apps
   - Refresh tokens for session management

2. **API Keys**: For service-to-service communication
   - Generated per service/client
   - Scoped permissions
   - Revocable and rotatable

3. **Mutual TLS**: For internal service communication
   - Client certificate verification
   - Certificate-based authentication
   - No token storage required

**Authorization**: Policy-based access control (PBAC)

```
access = evaluate_policy(
  subject=resident.id,
  actor=api_key.owner,
  action=read,
  resource=resident.memory,
  context={session_type: "admin"}
)
```

**Tradeoffs**:

- **Pros**: Flexible, supports multiple use cases, scalable
- **Cons**: Multiple authentication paths to maintain, complex authorization logic

### Alternative considered**: JWT-only - rejected due to:
- No revocation mechanism
- Token refresh complexity
- Not ideal for service-to-service

## Storage and Persistence

### Decision: Encrypted at Rest with Key Management

**Decision**: Encrypt all sensitive data at rest using AES-256-GCM.

**Implementation**:

1. **Key Management**:
   - Encryption keys stored in secure vault (Vault, AWS KMS, etc.)
   - Keys rotated periodically
   - Key access audited

2. **Data Encryption**:
   - Memory content encrypted
   - Metadata unencrypted (for query performance)
   - Backup data encrypted

3. **Vault Integration**:
   - Environment variable for vault address
   - Token-based authentication
   - Auto-rotation support

**Tradeoffs**:

- **Pros**: Data protection, compliance, trust
- **Cons**: Key management complexity, performance overhead, dependency on vault

### Alternative considered**: Plaintext storage - rejected due to:
- Security risk
- Compliance issues
- Violates stated privacy principles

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
    "context_size": 32768,
    "tool_call_format": "json"
  }
}
```

**Rationale**:

- Enables intelligent tool/model selection
- Prevents incompatible configurations
- Allows graceful degradation

**Implementation**:

1. Residents declare capabilities during creation
2. House validates capability compatibility
3. Runtime selects appropriate model/tool based on resident capabilities
4. Fallback strategies for capability mismatches

## Configuration Management

### Decision: Environment Variables + Config Files

**Decision**: Use environment variables for secrets and config files for structure.

**Structure**:

```
.env              # Secrets (gitignored)
config.yaml       # Application configuration
models.yaml       # Model definitions
providers.yaml    # Provider configurations
```

**Environment Variables**:

- Database connection strings
- API keys and tokens
- Vault addresses
- Feature flags

**Config Files**:

- Application settings
- Default resident templates
- Access control policies
- Room definitions

**Tradeoffs**:

- **Pros**: Clear separation of secrets and config, version control friendly
- **Cons**: Multiple configuration sources, potential for mismatch

## Testing Strategy

### Decision: Multi-Layer Testing

**Testing Layers**:

1. **Unit Tests**: Individual functions and classes
2. **Integration Tests**: API endpoints and database interactions
3. **End-to-End Tests**: Full workflows through API
4. **Security Tests**: Penetration testing, audit logging verification

**Test Frameworks**:

- **Unit**: Jest (JavaScript) / pytest (Python for tools)
- **Integration**: Supertest (HTTP API testing)
- **E2E**: Cypress or Playwright
- **Security**: OWASP ZAP, custom security tests

## Deployment Strategy

### Decision: Containerized with Kubernetes Support

**Decision**: Package as Docker containers, with Kubernetes manifests.

**Containerization**:

- Single service per container
- Health check endpoints
- Graceful shutdown support
- Environment-based configuration

**Kubernetes Support**:

- Deployment manifests
- Service definitions
- Ingress configuration
- Persistent volume claims

**Tradeoffs**:

- **Pros**: Portable, scalable, well-supported ecosystem
- **Cons**: Container orchestration complexity for simple deployments

### Alternative considered**: Monolithic binary - rejected due to:
- Less flexible deployment options
- No container ecosystem benefits
- Harder to scale

## Logging and Observability

### Decision: Structured Logging with Metrics

**Logging**:

- JSON structured logs
- Log levels: DEBUG, INFO, WARN, ERROR
- Correlation IDs for request tracing
- Sensitive data filtering

**Metrics**:

- Prometheus metrics endpoint
- Request counts and latencies
- Error rates
- Resource usage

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

**Alternative considered**: Python - rejected due to:
- Less suitable for real-time systems
- weaker typing than TypeScript

## Security Considerations

### Decision: Defense in Depth

**Security Layers**:

1. **Transport Security**: TLS 1.3 only
2. **Authentication**: Multiple mechanisms (OAuth, API keys, mTLS)
3. **Authorization**: Policy-based access control
4. **Encryption**: AES-256-GCM at rest
5. **Audit Logging**: All access decisions logged
6. **Secret Management**: External vault integration
7. **Rate Limiting**: Per-client quotas
8. **Input Validation**: Strict validation on all inputs

### Security Tools

- **Static Analysis**: SonarQube, Semgrep
- **Dependency Scan**: Snyk, Dependabot
- **Penetration Testing**: OWASP ZAP, Burp Suite
- **Secret Detection**: Git-secrets, gitleaks

## Conclusion

This document records the technology decisions for The House project, including tradeoff analysis and alternatives considered. Each decision aligns with the project's principles of local-first operation, model-agnosticism, and privacy-respecting architecture.

Decisions should be revisited as the project matures and new requirements emerge.
