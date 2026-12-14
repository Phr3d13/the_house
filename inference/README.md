# House Inference System

This directory contains the House-owned inference subsystem.

- `daemon/` — pinned Ollama-derived daemon source, imported as a verified source snapshot (without upstream Git history).
- `engines/` — future separately maintained execution engines, beginning with llama.cpp if/when House needs to modify it directly.
- `patches/` — reviewed House-specific patch sets where maintaining a small patch is safer than an untraceable vendor edit.
- `upstream-lock.json` — exact upstream source and engine revisions used by the current baseline.

The first source import is intentionally isolated from the Node application. The daemon builds independently. House supervises its process lifecycle as a loopback-only child: startup waits for a healthy version endpoint, and shutdown signals only the child House launched. The versioned daemon control API remains future work.

Managed mode uses a separate House-owned model directory by default. Use `HOUSE_INFERENCE_MODELS` to select a different dedicated store; do not share one writable model store between House and a system Ollama service.

**Do not place resident identity, memory, conversation, tool authorization, or work ownership in this directory.** Those remain House Core responsibilities.

See [the architecture and migration plan](../docs/HOUSE_INFERENCE_SYSTEM.md) and [the existing inference backend contract](../docs/INFERENCE_BACKEND_CONTRACT.md).
