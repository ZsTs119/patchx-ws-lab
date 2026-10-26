import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const moduleUrl = new URL("../modules/tts-nonblocking-recovery.json", import.meta.url);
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

function faultStep(scenario, operation) {
  return stepsFor(scenario, "rest_request").find((step) =>
    step.path === "/api/v1/dev/ws-lab/faults/tts" &&
    step.body?.operation === operation
  );
}

test("tts nonblocking recovery module is registered with three strict scenarios", async () => {
  const { moduleConfig, registry } = await loadContracts();

  assert.ok(registry.modules.some((item) =>
    item.id === moduleConfig.id &&
    item.path === "./modules/tts-nonblocking-recovery.json"
  ));
  assert.equal(moduleConfig.scenarios.length, 3);
  assert.deepEqual(
    moduleConfig.scenarios.map((scenario) => scenario.id),
    [
      "module.tts-nonblocking-recovery-reset-provider",
      "module.tts-nonblocking-recovery-tts-queue-fault",
      "module.tts-nonblocking-recovery-audio-prepare-fault"
    ]
  );
  for (const scenario of moduleConfig.scenarios) {
    assert.equal(scenario.stability, "strict");
    assert.equal(scenario.auto_connect, false);
    assert.ok(stepsFor(scenario, "connect_ws").length, `${scenario.id} must connect explicitly`);
    assert.ok(stepsFor(scenario, "send_hello").length, `${scenario.id} must send hello`);
    assert.ok(stepsFor(scenario, "disconnect").length, `${scenario.id} must disconnect`);
  }
});

test("reset-provider scenario forces connection-level TTS rebuild and proves normal audio output", async () => {
  const { moduleConfig } = await loadContracts();
  const scenario = moduleConfig.scenarios[0];
  const reset = faultStep(scenario, "reset_connection_tts");

  assert.ok(reset, "reset fault request is required");
  assert.equal(reset.expect_status, 200);
  assert.equal(reset.expect_json?.["data.operation"], "reset_connection_tts");
  assert.equal(reset.expect_number_min?.["data.matched"], 1);
  assert.ok(stepsFor(scenario, "wait_ws").some((step) =>
    step.type === "tts" && step.state === "sentence_start"
  ));
  assert.ok(stepsFor(scenario, "expect_binary").length);
  assert.ok(stepsFor(scenario, "wait_ws").some((step) =>
    step.type === "tts" && step.state === "stop" && step.reason === "complete"
  ));
  assert.ok(stepsFor(scenario, "expect_no_ws").some((step) =>
    step.type === "service_status" && step.payload?.status === "failed"
  ));
});

test("queue fault scenarios require service_status failed and log evidence", async () => {
  const { moduleConfig } = await loadContracts();
  const [, ttsQueue, audioPrepare] = moduleConfig.scenarios;

  for (const [scenario, operation, logKeyword] of [
    [ttsQueue, "tts_queue_unhealthy", "tts_enqueue_rejected_unhealthy"],
    [audioPrepare, "audio_prepare_unhealthy", "audio_enqueue_rejected_unhealthy"]
  ]) {
    const fault = faultStep(scenario, operation);
    assert.ok(fault, `${scenario.id} must call ${operation}`);
    assert.equal(fault.expect_status, 200);
    assert.equal(fault.expect_json?.["data.operation"], operation);
    assert.equal(fault.expect_number_min?.["data.matched"], 1);
    assert.ok(stepsFor(scenario, "wait_ws").some((step) =>
      step.type === "service_status" &&
      step.payload?.service === "tts" &&
      step.payload?.status === "failed" &&
      step.payload?.reason === "synthesize_failed"
    ));
    assert.ok(stepsFor(scenario, "log_expect").some((step) =>
      step.keywords.includes(logKeyword)
    ));
    assert.ok(stepsFor(scenario, "expect_no_ws").some((step) =>
      step.type === "goodbye"
    ));
  }
});
