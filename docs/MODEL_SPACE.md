# Model Space worker deployment

House Model Space allows an explicitly enrolled machine to contribute local inference without opening an inbound listener on that machine or installing a separate Ollama service. The House Worker provisions a House-managed inference runtime in its own user cache and keeps one authenticated outbound connection to House.

## Supported worker targets

The worker release script builds these six executable targets:

- Linux amd64 and arm64
- Windows amd64 and arm64
- macOS amd64 and arm64

Worker platform values use Go's names: `linux`, `windows`, and `darwin`. House normalizes its Windows `win32` platform name to `windows` before comparing a worker target. Architectures are normalized to `amd64` and `arm64`.

Building a worker executable for a target does not itself create that target's inference runtime. House serves its bundled managed runtime when the worker matches the House server's own platform and architecture. For other targets, a corresponding runtime bundle must be staged on the House server.

## Staging another platform's runtime

The default runtime bundle root is:

```text
<dataDir>/model-space/runtimes/
```

Set `HOUSE_MODEL_SPACE_RUNTIME_ROOT` to use a different directory. Each staged runtime belongs in a directory named `<platform>-<architecture>`, for example:

```text
runtimes/
  windows-amd64/
    ollama.exe
    build/
      lib/
        ollama/
          ...
  darwin-arm64/
    ollama
    lib/
      ollama/
        ...
  linux-arm64/
    ollama
    build/
      lib/
        ollama/
          ...
```

The executable must be named `ollama.exe` for Windows and `ollama` for Linux/macOS. Runtime dependencies may be placed under `build/lib/ollama` or `lib/ollama`; House includes regular files from those directories in the manifest. Symlinks are deliberately excluded.

Build each runtime from the House-vendored inference source for its actual target platform and architecture. Do not copy a Linux executable into a Windows or macOS folder and rename it. The staged bundle must be complete enough to start on the target host.

House creates a protocol-v2 manifest per target containing each file's relative path, byte size, SHA-256 digest, executable flag, and runtime environment. It serves only files named in that manifest and requires the worker's node-scoped credential. The worker independently validates the manifest, downloads each file to a temporary file, checks size and SHA-256, and atomically installs verified files into its private runtime cache.

The server caches each target's manifest in memory. Restart House after replacing a staged runtime bundle so the manifest is rebuilt from the new files.

If a staged bundle is missing, House returns `runtime_not_available` with the worker's platform and architecture. The worker cannot fall back to an arbitrary system Ollama installation.

## Pairing and connection flow

1. An owner creates a short-lived, single-use enrollment key from the Model Space panel.
2. The worker uses that key once and receives a separate node-scoped bearer credential.
3. The worker downloads the target runtime manifest and verified runtime files over HTTPS.
4. The worker starts the runtime bound to loopback on an operating-system-assigned port.
5. The worker initiates a persistent outbound NDJSON connection to House.
6. House authenticates the worker, records heartbeat/capability observations, and dispatches eligible inference requests through the Model Space provider adapter.

Remote House URLs must use HTTPS. Plain HTTP is allowed only for loopback development. TLS certificate verification remains enabled by the worker. A reverse proxy must preserve the long-lived streaming request and response.

The worker receives inference messages, model options, House-assembled context, and bounded tool definitions. It does not receive House memory, conversation, filesystem, owner-credential, or general tool permissions. Any tool call produced by the model returns to House for normal authorization and execution.

## Current limitations

- Model weights are not synchronized or provisioned by the worker protocol yet. A worker advertises only models already present in its House-managed model cache.
- Each worker connection runs one inference job at a time.
- Cancellation remains unconfirmed unless the worker can establish that its local backend stopped. The current bundled runtime path reports cancellation conservatively.
- Hardware telemetry is observational. No CPU, RAM, or GPU capacity is reserved for House.

These limitations are represented in the worker protocol and must not be described as completed capabilities.
