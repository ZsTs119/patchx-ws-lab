import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const moduleUrl = new URL("../modules/doubao-api-key-auth.json", import.meta.url);
const registryUrl = new URL("../modules/registry.json", import.meta.url);

async function loadContracts() {
  return {
    moduleConfig: JSON.parse(await readFile(moduleUrl, "utf8")),
    registry: JSON.parse(await readFile(registryUrl, "utf8"))
  };
}

function stepsFor(scenario, action) {
  return scenario.steps.filter((step) => step.action === action);
}

test("doubao api-key auth module is registered with a strict ASR/TTS closed-loop scenario", async () => {
  const { moduleConfig, registry } = await loadContracts();

  assert.ok(registry.modules.some((item) =>
    item.id === moduleConfig.id &&
    item.path === "./modules/doubao-api-key-auth.json"
  ));
  assert.equal(moduleConfig.scenarios.length, 1);

  const [scenario] = moduleConfig.scenarios;
  assert.equal(scenario.id, "module.doubao-api-key-auth-asr-tts");
  assert.equal(scenario.stability, "strict");
  assert.equal(scenario.auto_connect, false);
  assert.ok(stepsFor(scenario, "set_audio_profile").some((step) =>
    step.profile?.format === "pcm" &&
    step.profile?.sample_rate === 24000
  ));
  assert.ok(stepsFor(scenario, "connect_ws").length);
  assert.ok(stepsFor(scenario, "send_hello").length);
  assert.ok(stepsFor(scenario, "disconnect").length);
});

test("doubao api-key auth scenario exercises TTS generation, ASR recognition, and auth logs", async () => {
  const { moduleConfig } = await loadContracts();
  const [scenario] = moduleConfig.scenarios;
  const streamTts = stepsFor(scenario, "stream_tts")[0];
  const logExpect = stepsFor(scenario, "log_expect")[0];

  assert.ok(streamTts, "stream_tts step is required");
  assert.equal(streamTts.require_speech, true);
  assert.ok(streamTts.min_outbound_binary >= 8);
  assert.ok(streamTts.expect_during.some((expectation) =>
    expectation.type === "stt"
  ));
  assert.ok(streamTts.expect_during.some((expectation) =>
    expectation.type === "tts" &&
    expectation.state === "sentence_start"
  ));
  assert.ok(streamTts.expect_during.some((expectation) =>
    expectation.kind === "binary" &&
    expectation.direction === "server"
  ));

  assert.ok(logExpect, "log_expect step is required");
  assert.equal(logExpect.scope, "global");
  assert.ok(logExpect.keywords.includes("doubao_asr: 构造WebSocket鉴权请求头 auth_mode=api_key"));
  assert.ok(logExpect.keywords.includes("doubao_bidi: 构造WebSocket鉴权请求头 auth_mode=api_key"));
  assert.ok(logExpect.keywords.includes("resource_id=seed-tts-1.0"));
  assert.ok(stepsFor(scenario, "log_summary").some((step) => step.min_milestone === "asr"));
  assert.ok(stepsFor(scenario, "expect_no_ws").some((step) =>
    step.type === "service_status" &&
    step.payload?.status === "failed"
  ));
  assert.ok(stepsFor(scenario, "expect_no_ws").some((step) =>
    step.type === "goodbye"
  ));
});
