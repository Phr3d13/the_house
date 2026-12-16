import test from "node:test";
import assert from "node:assert/strict";
import { mergeModelCatalogs } from "../src/ui/model-catalog.js";

test("keeps runtime availability distinct from Ollama-advertised capabilities and tuning", () => {
  const models = mergeModelCatalogs(
    { availableHandles: ["ollama/qwen3:4b", "cloud/model"] },
    { models: [
      {
        name: "qwen3:4b",
        capabilities: ["completion", "tools", "thinking"],
        thinking: { values: [false, true], default: false },
        thinking_control: {
          supported: true, values: [false, true], configurable: true,
          can_disable: true, can_enable: true, default: false,
        },
        model_metadata: { basename: "Qwen3", finetune: "Thinking", version: "2507", license: "apache-2.0" },
        declared_tuning: "thinking",
        loaded: true,
      },
      {
        name: "qwen3:4b-instruct",
        capabilities: ["completion", "tools", "thinking"],
        thinking: { values: [false, true], default: false },
        thinking_control: {
          supported: true, values: [false, true], configurable: true,
          can_disable: true, can_enable: true, default: false,
        },
        model_metadata: { basename: "Qwen3", finetune: "Instruct", version: "2507", license: "apache-2.0" },
        declared_tuning: "instruct",
        loaded: false,
      },
      { name: "qwen3:0.6b", capabilities: ["completion", "tools"], loaded: false },
    ] },
  );

  const thinkingModel = models.find(model => model.handle === "ollama/qwen3:4b");
  const instructModel = models.find(model => model.handle === "ollama/qwen3:4b-instruct");
  const providerOnlyModel = models.find(model => model.handle === "ollama/qwen3:0.6b");

  assert.equal(thinkingModel.runtimeAvailable, true);
  assert.deepEqual(thinkingModel.ollama.capabilities, ["completion", "tools", "thinking"]);
  assert.equal(thinkingModel.ollama.declaredTuning, "thinking");
  assert.equal(thinkingModel.ollama.modelMetadata.finetune, "Thinking");
  assert.deepEqual(thinkingModel.ollama.thinking, { values: [false, true], default: false });
  assert.deepEqual(thinkingModel.ollama.thinkingControl, {
    supported: true, values: [false, true], configurable: true,
    canDisable: true, canEnable: true, default: false,
  });

  assert.equal(instructModel.runtimeAvailable, false);
  assert.equal(instructModel.ollama.declaredTuning, "instruct");
  assert.equal(instructModel.ollama.modelMetadata.finetune, "Instruct");
  // Instruct tuning does not erase independently advertised thinking support.
  assert.ok(instructModel.ollama.capabilities.includes("thinking"));
  assert.deepEqual(instructModel.ollama.thinking, { values: [false, true], default: false });
  assert.deepEqual(instructModel.ollama.thinkingControl, {
    supported: true, values: [false, true], configurable: true,
    canDisable: true, canEnable: true, default: false,
  });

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
        thinkingControl: null,
        modelMetadata: { basename: null, finetune: null, version: null, license: null },
        declaredTuning: null,
        advertisedContext: null,
        allocatedContext: null,
        loaded: false,
        inspectionError: null,
      },
    },
  ]);
});


test("accepts provider-qualified runtime model entries such as Model Space workers", () => {
  const models = mergeModelCatalogs([
    { provider_id: "model-space", model_id: "qwen3:4b", loaded: true, capabilities: ["completion", "tools"], size_bytes: 1234 },
  ], {});
  assert.deepEqual(models, [{
    handle: "model-space/qwen3:4b",
    runtimeAvailable: true,
    ollama: null,
    provider_id: "model-space",
    model_id: "qwen3:4b",
    loaded: true,
    capabilities: ["completion", "tools"],
    size_bytes: 1234,
  }]);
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

test("does not classify unknown provider tuning labels", () => {
  const [model] = mergeModelCatalogs({}, {
    models: [{
      name: "custom:model",
      model_metadata: { finetune: "Chat" },
      declared_tuning: null,
    }],
  });
  assert.equal(model.ollama.modelMetadata.finetune, "Chat");
  assert.equal(model.ollama.declaredTuning, null);
});
