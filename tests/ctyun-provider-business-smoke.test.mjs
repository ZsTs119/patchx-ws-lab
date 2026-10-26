import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { ScenarioRunner } from "../src/core/scenario-runner.js";

const moduleUrl = new URL("../modules/ctyun-provider-business-smoke.json", import.meta.url);
const registryUrl = new URL("../modules/registry.json", import.meta.url);

test("CTYun business module registers the five required single-client scenarios", async () => {
  const manifest = JSON.parse(await readFile(moduleUrl, "utf8"));
  const registry = JSON.parse(await readFile(registryUrl, "utf8"));

  assert.ok(registry.modules.some((entry) => entry.id === manifest.id));
  assert.deepEqual(
    manifest.scenarios.map((scenario) => scenario.id),
    [
      "ctyun.single-turn-chat",
      "ctyun.multi-turn-context",
      "ctyun.function-tool",
      "ctyun.l0-l1-l2-speculative",
      "ctyun.interrupt-reconnect"
    ]
  );

  for (const scenario of manifest.scenarios) {
    const actions = scenario.steps.map((step) => step.action);
    if (scenario.id === "ctyun.function-tool") {
      const probe = scenario.steps.find((step) => step.action === "rest_request");
      assert.equal(probe?.method, "PUT");
      assert.equal(probe?.path, "/api/v1/llm-levels");
      assert.equal(probe?.expect_json?.["data.validation.valid"], true);
      assert.deepEqual(
        probe?.body?.selections?.map(({ level, provider }) => ({ level, provider })),
        [
          { level: "L0", provider: "ctyun" },
          { level: "L1", provider: "ctyun" },
          { level: "L2", provider: "ctyun" }
        ]
      );
      continue;
    }
    assert.ok(actions.includes("connect_ws"), `${scenario.id} must connect`);
    assert.ok(actions.includes("send_hello"), `${scenario.id} must send hello`);
    assert.ok(actions.includes("drain_ws"), `${scenario.id} must drain setup greeting`);
    assert.ok(
      scenario.steps
        .filter((step) => step.action === "drain_ws")
        .every((step) => step.min_wait_ms >= 5000),
      `${scenario.id} must keep a bounded minimum greeting drain window`
    );
    assert.ok(
      scenario.steps.some((step) => (
        step.action === "wait_ws"
        && step.type === "tts"
        && step.state === "sentence_start"
        && step.payload_text_non_empty === true
      )),
      `${scenario.id} must wait for model-visible TTS text`
    );
    assert.ok(
      !scenario.steps.some((step) => step.action === "wait_ws" && step.type === "llm"),
      `${scenario.id} must not treat llm control messages as a terminal response`
    );
  }

  const singleTurnLogStep = manifest.scenarios[0].steps.find((step) => step.action === "log_expect");
  assert.ok(singleTurnLogStep.keywords.includes("provider=ctyun"));
  assert.ok(singleTurnLogStep.keywords.includes("temperature=1.1"));
  assert.ok(singleTurnLogStep.keywords.includes("repetition_penalty=1.1"));

  const multiTurnTexts = manifest.scenarios[1].steps
    .filter((step) => step.action === "send_text")
    .map((step) => step.text);
  assert.ok(multiTurnTexts.every((text) => !/(记住|记忆|偏好)/u.test(text)));
});

test("drain_ws waits for a quiet period after the last server event", async () => {
  const previousWindow = globalThis.window;
  globalThis.window = globalThis;

  const subscribers = new Set();
  const store = {
    subscribe(callback) {
      subscribers.add(callback);
      return () => subscribers.delete(callback);
    }
  };
  const runner = new ScenarioRunner({
    store,
    wsClient: {},
    api: {},
    getHello: () => ({}),
    getText: () => "",
    getFilters: () => ({}),
    getWsUrl: () => "",
    getIdentity: () => ({}),
    getCapabilities: () => ({})
  });

  try {
    const startedAt = performance.now();
    const pending = runner.waitForServerQuiet({ quiet_ms: 30, min_wait_ms: 150, timeout_ms: 250 });
    setTimeout(() => {
      for (const subscriber of subscribers) {
        subscriber({ direction: "server", payload: { type: "tts", state: "sentence_start" } });
      }
    }, 15);
    const result = await pending;
    assert.equal(result.observedEvents, 1);
    assert.equal(result.minWaitMs, 150);
    assert.ok(performance.now() - startedAt >= 140);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});
