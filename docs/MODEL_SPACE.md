# Model Space worker deployment

House Model Space allows an explicitly enrolled machine to contribute local inference without opening an inbound listener on that machine or installing a separate Ollama service. The House Worker provisions a House-managed inference runtime in its own user cache and keeps one authenticated outbound connection to House.

## Supported worker targets

The worker release script builds these six executable targets:

- Linux amd64 and arm64
- Windows amd64 and arm64
- macOS amd64 and arm64

Worker platform values use Go's names: `linux`, `windows`, and `darwin`. House normalizes its Windows `win32` platform name to `windows` before comparing a worker target. Architectures are normalized to `amd64` and `arm64`.

Building a worker executable for a target does not itself create that target's inference runtime. House serves its bundled managed runtime when the worker matches the House server's own platform and architecture. For other targets, a corresponding runtime bundle must be staged on the House server.

## Staging platform and backend runtimes

The default runtime bundle root is:

```text
<dataDir>/model-space/runtimes/
```

Set `HOUSE_MODEL_SPACE_RUNTIME_ROOT` to use a different directory. Runtime bundles are organized first by worker platform/architecture, then by acceleration backend:

```text
runtimes/
  linux-amd64/
    cpu/
      ollama
      build/lib/ollama/...
    cuda/
      ollama
      build/lib/ollama/cuda_v13/...
    vulkan/
      ollama
      build/lib/ollama/vulkan/...
  linux-arm64/
    cpu/
      ollama
      build/lib/ollama/...
  windows-amd64/
    cpu/
      ollama.exe
      build/lib/ollama/...
    vulkan/
      ollama.exe
      build/lib/ollama/vulkan/...
  darwin-arm64/
    cpu/
      ollama
      lib/ollama/...
    metal/
      ollama
      lib/ollama/...
```

Use the backend directory names `cpu`, `cuda`, `rocm`, `vulkan`, and `metal`. The executable must be named `ollama.exe` on Windows and `ollama` on Linux/macOS. Supporting libraries belong under `build/lib/ollama` or `lib/ollama`. House includes regular files and safely resolved in-bundle file symlinks from those locations in the manifest. File symlinks are materialized as regular files for workers; directory symlinks and links resolving outside the runtime bundle are excluded.

Build each bundle from the House-vendored inference source for its actual target platform, architecture, and backend. Do not copy a Linux executable into a Windows or macOS folder and rename it. Do not put an NVIDIA-only build into the `cpu` directory. A bundle must include its complete executable and runtime dependencies.

A flat legacy bundle directly under `<platform>-<architecture>/` is still accepted when it has the target executable. Backend-specific subdirectories take precedence over a flat bundle. New build pipelines should always use the backend-specific layout so House can select each package independently.

### Optional runtime compatibility catalog

A bundle may include `house-runtime-catalog.json` at its root. This file is separate from the runtime's own `house-runtime.json` and lets the server reject a package before provisioning when its declared target or minimum driver requirement does not match the worker. Example:

```json
{
  "schema_version": 1,
  "platform": "linux",
  "architecture": "amd64",
  "backends": ["cuda", "cpu"],
  "minimum_driver_versions": {
    "cuda": "550.54.14"
  }
}
```

The platform and architecture must match the bundle directory and enrolled worker. Backend names are limited to `cpu`, `cuda`, `rocm`, `vulkan`, and `metal`. Driver versions are numeric dotted versions and are compared component by component. A required driver that is missing, unparseable, or below the minimum makes that backend ineligible; House can then select another staged backend, including CPU. An absent catalog preserves legacy bundle behavior. A present but malformed catalog fails closed for that bundle.

## Hardware-aware backend selection

The worker reports CPU architecture/model and logical processor count, memory, detected GPU devices and vendors, driver information when available, and compute backends it can actually detect. GPU discovery uses platform-native inventory plus available tools such as `nvidia-smi`, `vulkaninfo`, and `rocminfo`; a missing optional utility does not prevent CPU participation.

House ranks the worker's reported backends, then filters that preference against packages actually staged for the worker's platform and architecture:

1. NVIDIA CUDA
2. AMD ROCm
3. Apple Metal
4. Vulkan on a detected supported GPU
5. CPU

This is a preference order, not a promise that every backend exists on every platform. House chooses the highest-ranked backend for which it has a matching bundle. If the preferred GPU package is missing but a CPU package is available, House selects CPU instead of failing the worker. If no matching package exists, runtime provisioning returns `runtime_not_available`.

The worker validates the selected backend name, platform, architecture, entrypoint, file paths, file sizes, and SHA-256 digests. It downloads each file to a private temporary file, checks its byte count and digest, then atomically installs it in its private runtime cache. The runtime manifest identifies the selected backend and records why it was selected.

Building a House Worker executable does not build inference runtime packages. The worker executable is a small Go program; native inference bundles must be built separately for each required platform/backend combination.

The server caches each target/backend manifest in memory. Restart House after replacing a staged runtime bundle so the manifest is rebuilt from the new files.

## Pairing and connection flow

1. An owner creates a short-lived, single-use enrollment key from the Model Space panel.
2. The worker uses that key once and receives a separate node-scoped bearer credential.
3. The worker downloads the target runtime manifest and verified runtime files over HTTPS.
4. The worker starts the runtime bound to loopback on an operating-system-assigned port.
5. The worker initiates a persistent outbound NDJSON connection to House.
6. House authenticates the worker, records heartbeat/capability observations, and dispatches eligible inference requests through the Model Space provider adapter.

After pairing, the worker can list House-installed models and explicitly transfer one selected model into its private model cache:

```sh
house-worker models
house-worker install --model qwen3:4b
```

Model transfer uses the worker's node-scoped credential. House sends a manifest describing only the selected model's referenced content-addressed blobs. The worker supports byte-range resume for interrupted transfers, verifies every blob's SHA-256 digest, and installs the model's named manifest only after all blobs are verified. Repeating the same install command resumes retained partial data. The entire House model store is never copied.

Remote House URLs must use HTTPS. Plain HTTP is allowed only for loopback development. TLS certificate verification remains enabled by the worker. A reverse proxy must preserve the long-lived streaming request and response.

The worker receives inference messages, model options, House-assembled context, and bounded tool definitions. It does not receive House memory, conversation, filesystem, owner-credential, or general tool permissions. Any tool call produced by the model returns to House for normal authorization and execution.

## Current limitations

- Model transfer is explicit and model-by-model through the node-authenticated transfer endpoints; the worker advertises only fully installed models in its private House-managed model cache.
- Each worker connection runs one inference job at a time.
- Cancellation remains unconfirmed unless the worker can establish that its local backend stopped. The current bundled runtime path reports cancellation conservatively.
- Hardware telemetry is observational. No CPU, RAM, or GPU capacity is reserved for House.

These limitations are represented in the worker protocol and must not be described as completed capabilities.
