import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const moduleUrl = new URL("../modules/music-windowed-burst-delivery.json", import.meta.url);
const registryUrl = new URL("../modules/registry.json", import.meta.url);

async function loadContracts() {
  return {
    moduleConfig: JSON.parse(await readFile(moduleUrl, "utf8")),
    registry: JSON.parse(await readFile(registryUrl, "utf8"))
  };
}

function step(scenario, action) {
  return scenario.steps.find((candidate) => candidate.action === action);
}

test("music windowed burst module registers five strict closed-loop scenarios", async () => {
  const { moduleConfig, registry } = await loadContracts();
  assert.ok(registry.modules.some((item) =>
    item.id === moduleConfig.id &&
    item.path === "./modules/music-windowed-burst-delivery.json"
  ));
  assert.equal(moduleConfig.scenarios.length, 5);
  assert.deepEqual(
    moduleConfig.scenarios.map((scenario) => scenario.id),
    [
      "module.music-windowed-burst-delivery-paced-baseline",
      "module.music-windowed-burst-delivery-natural-complete",
      "module.music-windowed-burst-delivery-interrupt",
      "module.music-windowed-burst-delivery-white-noise-paced",
      "module.music-windowed-burst-delivery-text-burst-regression"
    ]
  );
  for (const scenario of moduleConfig.scenarios) {
    assert.equal(scenario.stability, "strict");
    assert.equal(scenario.auto_connect, false);
    assert.deepEqual(
      step(scenario, "send_hello")?.set?.unlocked_efunc_list,
      [116],
      `${scenario.id} must unlock the deterministic singing tier`
    );
    assert.ok(step(scenario, "disconnect"), `${scenario.id} must close its connection`);
    assert.ok(step(scenario, "reset_playback_stats"), `${scenario.id} must reset playback stats before its request`);
  }
});

test("paced and windowed profiles use the same deterministic cached song and natural completion gates", async () => {
  const { moduleConfig } = await loadContracts();
  const [paced, windowed] = moduleConfig.scenarios;
  const pacedText = step(paced, "send_text").text;
  assert.equal(pacedText, "请播放歌曲超级棒棒糖3");
  assert.equal(step(windowed, "send_text").text, pacedText);

  const pacedProfile = step(paced, "set_playback_profile").profile;
  const windowedProfile = step(windowed, "set_playback_profile").profile;
  assert.equal(pacedProfile.frame_duration, 60);
  assert.equal(windowedProfile.frame_duration, 60);
  assert.equal(pacedProfile.delivery_mode, "paced");
  assert.equal(windowedProfile.delivery_mode, "paced");
  assert.equal(pacedProfile.music_delivery_mode, "paced");
  assert.equal(windowedProfile.music_delivery_mode, "windowed_burst");

  for (const scenario of [paced, windowed]) {
    assert.ok(step(scenario, "drain_ws"));
    const marker = step(scenario, "mark_binary_cadence");
    assert.equal(marker.tts_type, "music");
    const playback = step(scenario, "expect_playback_stats");
    assert.equal(playback.scope, "current_lifecycle");
    assert.equal(playback.expected_tts_type, "music");
    assert.equal(playback.expected_media_type, "music");
    assert.equal(playback.decoded_equals_received, true);
    assert.equal(playback.played_equals_received, true);
    assert.equal(playback.pending_empty, true);
    assert.equal(playback.scheduled_empty, true);
    assert.equal(playback.max_dropped_frames, 0);
    assert.equal(playback.max_decode_errors, 0);
    assert.equal(playback.max_profile_mismatch, 0);
    assert.equal(playback.max_capacity_exceeded, 0);
  }

  const cadence = step(windowed, "expect_windowed_binary_cadence");
  assert.equal(cadence.window_gap_threshold_ms, 3000);
  assert.ok(cadence.min_window_count >= 3);
  assert.ok(cadence.min_initial_window_frames >= 150);
  assert.ok(cadence.max_initial_window_frames <= 170);
  assert.ok(cadence.min_refill_gap_ms >= 4000);
  assert.ok(cadence.max_refill_gap_ms <= 5600);
  assert.equal(cadence.max_post_tts_stop_binary, 0);
  assert.equal(cadence.require_complete_metrics, true);
  assert.equal(cadence.require_target_stop, true);
});

test("interrupt, white-noise, and text regression scenarios preserve their independent boundaries", async () => {
  const { moduleConfig } = await loadContracts();
  const [, , interrupt, whiteNoise, textBurst] = moduleConfig.scenarios;

  assert.ok(interrupt.steps.some((candidate) =>
    candidate.action === "send_json" && candidate.payload?.type === "interrupt"
  ));
  assert.ok(interrupt.steps.some((candidate) =>
    candidate.action === "wait_ws" &&
    candidate.type === "tts" &&
    candidate.state === "stop" &&
    candidate.reason === "interrupt"
  ));
  assert.ok(interrupt.steps.some((candidate) =>
    candidate.action === "expect_no_ws" &&
    candidate.kind === "binary" &&
    candidate.timeout_ms >= 4800
  ));

  assert.equal(step(whiteNoise, "set_playback_profile").profile.music_delivery_mode, "windowed_burst");
  assert.ok(step(whiteNoise, "send_text").text.includes("白噪声"));
  assert.ok(whiteNoise.steps.some((candidate) =>
    candidate.action === "wait_ws" &&
    candidate.type === "tts" &&
    candidate.state === "start" &&
    candidate.payload?.tts_type === "music" &&
    candidate.timeout_ms >= 30000
  ));
  const whitePlayback = step(whiteNoise, "expect_playback_stats");
  assert.equal(whitePlayback.expected_effective_delivery_mode, "paced");
  assert.equal(whitePlayback.expected_media_type, "white_noise");

  const textProfile = step(textBurst, "set_playback_profile").profile;
  assert.equal(textProfile.delivery_mode, "burst");
  assert.equal(textProfile.music_delivery_mode, "windowed_burst");
  const textPlayback = step(textBurst, "expect_playback_stats");
  assert.equal(textPlayback.scope, "current_lifecycle");
  assert.equal(textPlayback.expected_tts_type, "text");
  assert.equal(textPlayback.expected_effective_delivery_mode, "burst");
});
