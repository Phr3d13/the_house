import test from "node:test";
import assert from "node:assert/strict";
import { mergeModelCatalogs } from "../src/ui/model-catalog.js";

test("keeps runtime availability distinct from Ollama-advertised capabilities", () => {
  const models = mergeModelCatalogs(
    { availableHandles: ["ollama/qwen3:4b", "cloud/model"] },
    { models: [
      { name: "qwen3:4b", capabilities: ["completion", "tools"], loaded: true },
      { name: "qwen3:0.6b", capabilities: ["completion", "tools"], loaded: false },
    ] },
  );

  const runtimeModel = models.find(model => model.handle === "ollama/qwen3:4b");
  const providerOnlyModel = models.find(model => model.handle === "ollama/qwen3:0.6b");
  assert.equal(runtimeModel.runtimeAvailable, true);
  assert.deepEqual(runtimeModel.ollama.capabilities, ["completion", "tools"]);
  assert.equal(providerOnlyModel.runtimeAvailable, false);
  assert.deepEqual(providerOnlyModel.ollama.capabilities, ["completion", "tools"]);
  assert.equal(models.find(model => model.handle === "cloud/model").ollama, null);
});

test("falls back to runtime entries and ignores malformed provider entries", () => {
  const models = mergeModelCatalogs(
    { entries: [{ name: "ollama/qwen3:4b" }, {}, null] },
    { models: [null, { name: "" }, { name: "gemma3:4b", capabilities: "tools" }] },
  );
  assert.deepEqual(models, [
    { handle: "ollama/qwen3:4b", runtimeAvailable: true, ollama: null },
    {
      handle: "ollama/gemma3:4b",
      runtimeAvailable: false,
      ollama: {
        capabilities: [],
        thinking: null,
        advertisedContext: null,
        allocatedContext: null,
        loaded: false,
        inspectionError: null,
      },
    },
  ]);
});

test("accepts the runtime models.list array response shape", () => {
  const models = mergeModelCatalogs(
    [{ handle: "ollama/qwen3:4b" }, { name: "cloud/model" }, "ollama/gemma3:4b"],
    { models: [{ name: "qwen3:4b", capabilities: ["completion"] }] },
  );
  assert.equal(models.find(model => model.handle === "ollama/qwen3:4b").runtimeAvailable, true);
  assert.equal(models.find(model => model.handle === "cloud/model").runtimeAvailable, true);
  assert.equal(models.find(model => model.handle === "ollama/gemma3:4b").runtimeAvailable, true);
});
