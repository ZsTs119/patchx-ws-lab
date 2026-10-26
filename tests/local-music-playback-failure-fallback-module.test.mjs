import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const moduleUrl = new URL("../modules/local-music-playback-failure-fallback.json", import.meta.url);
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

function hasFallbackExpectation(scenario, action = "wait_ws") {
  return stepsFor(scenario, action).some((step) =>
    step.type === "tts" &&
    step.state === "sentence_start" &&
    step.payload_text_contains === "没能唱出来"
  );
}

test("local music failure module registers five strict closed-loop scenarios", async () => {
  const { moduleConfig, registry } = await loadContracts();
  assert.ok(registry.modules.some((item) =>
    item.id === moduleConfig.id &&
    item.path === "./modules/local-music-playback-failure-fallback.json"
  ));
  assert.equal(moduleConfig.scenarios.length, 5);
  assert.deepEqual(
    moduleConfig.scenarios.map((scenario) => scenario.id),
    [
      "module.local-music-playback-failure-fallback-file-disappears",
      "module.local-music-playback-failure-fallback-corrupt-audio",
      "module.local-music-playback-failure-fallback-user-interrupt",
      "module.local-music-playback-failure-fallback-success-regression",
      "module.local-music-playback-failure-fallback-white-noise-isolation"
    ]
  );
  for (const scenario of moduleConfig.scenarios) {
    assert.equal(scenario.stability, "strict");
    assert.equal(scenario.auto_connect, false);
    assert.ok(stepsFor(scenario, "disconnect").length, `${scenario.id} must disconnect`);
    assert.deepEqual(
      stepsFor(scenario, "send_hello")[0]?.set?.unlocked_efunc_list,
      [116],
      `${scenario.id} must use the deterministic singing unlock`
    );
  }
});

test("file disappearance and corrupt-audio scenarios mutate only the declared temporary fixture and restore it", async () => {
  const { moduleConfig } = await loadContracts();
  const [missing, corrupt] = moduleConfig.scenarios;

  for (const [scenario, operation] of [[missing, "move_aside"], [corrupt, "corrupt"]]) {
    const faultRequests = stepsFor(scenario, "rest_request")
      .filter((step) => step.path === "/api/v1/dev/ws-lab/faults/music-fixture");
    assert.ok(faultRequests.length >= 3);
    assert.equal(faultRequests[0].body.operation, "restore");
    assert.equal(faultRequests[0].body.relative_path, "01-WSLab音乐失败验收.mp3");
    assert.equal(faultRequests[1].body.operation, operation);
    assert.equal(faultRequests.at(-1).body.operation, "restore");
    assert.ok(faultRequests.every((step) =>
      step.body.relative_path === "01-WSLab音乐失败验收.mp3" &&
      !step.body.relative_path.includes("..") &&
      !step.body.relative_path.startsWith("/")
    ));
    assert.ok(hasFallbackExpectation(scenario));
    assert.ok(hasFallbackExpectation(scenario, "expect_no_ws"));
    assert.ok(stepsFor(scenario, "log_expect").some((step) =>
      step.keywords.includes("fallback_enqueued=true")
    ));
  }

  assert.ok(stepsFor(missing, "expect_no_ws").some((step) =>
    step.kind === "binary" && step.timeout_ms >= 1500
  ));
  assert.ok(stepsFor(missing, "send_text").length >= 2, "fallback scenario must prove the next turn still works");
});

test("interrupt, successful music, and white-noise paths explicitly prohibit the playback failure fallback", async () => {
  const { moduleConfig } = await loadContracts();
  const [, , interrupt, success, whiteNoise] = moduleConfig.scenarios;

  assert.ok(stepsFor(interrupt, "send_json").some((step) =>
    step.payload?.type === "interrupt"
  ));
  assert.ok(hasFallbackExpectation(interrupt, "expect_no_ws"));
  assert.ok(stepsFor(interrupt, "expect_no_ws").some((step) => step.type === "playmusic"));
  assert.ok(stepsFor(interrupt, "log_expect").some((step) =>
    step.keywords.includes("disposition=canceled") &&
    step.keywords.includes("fallback_attempted=false")
  ));

  assert.ok(stepsFor(success, "expect_binary").length);
  assert.ok(stepsFor(success, "wait_ws").some((step) =>
    step.type === "tts" && step.state === "stop" && step.payload?.tts_type === "music"
  ));
  assert.ok(hasFallbackExpectation(success, "expect_no_ws"));

  assert.equal(stepsFor(whiteNoise, "send_text")[0].text, "请播放白噪声耳部按摩");
  assert.ok(stepsFor(whiteNoise, "wait_ws").some((step) =>
    step.type === "playwhitenoise" && step.timeout_ms >= 60000
  ));
  assert.ok(stepsFor(whiteNoise, "wait_ws").some((step) =>
    step.type === "tts" &&
    step.state === "start" &&
    step.payload?.tts_type === "music"
  ));
  assert.ok(stepsFor(whiteNoise, "expect_binary").length);
  assert.ok(hasFallbackExpectation(whiteNoise, "expect_no_ws"));
});
