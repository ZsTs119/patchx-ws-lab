import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { ProtocolStore } from "../src/core/protocol-store.js";
import {
  binaryCadenceMismatch,
  playbackStatsMismatch,
  windowedBinaryCadenceMismatch
} from "../src/core/scenario-runner.js";

function addAt(store, event, timestampMs) {
  const added = store.add(event);
  added.at = new Date(timestampMs).toISOString();
  return added;
}

test("binary cadence exposes burst span, bytes, and lifecycle tail", () => {
  const store = new ProtocolStore();
  const base = Date.UTC(2026, 6, 28, 0, 0, 0);
  addAt(store, { direction: "server", kind: "binary", bytes: 10 }, base);
  addAt(store, { direction: "server", kind: "binary", bytes: 11 }, base + 2);
  addAt(store, { direction: "server", kind: "binary", bytes: 12 }, base + 4);
  addAt(store, { direction: "server", kind: "binary", bytes: 13 }, base + 6);
  addAt(store, {
    direction: "server",
    payload: { type: "tts", state: "sentence_end" }
  }, base + 180);

  const stats = store.binaryCadence({ targetFrameMs: 60, burstThresholdMs: 20 });

  assert.equal(stats.receivedFrames, 4);
  assert.equal(stats.receivedBytes, 46);
  assert.equal(stats.binarySpanMs, 6);
  assert.equal(stats.binaryBurstCount, 3);
  assert.equal(stats.tailToSentenceEndMs, 174);
  assert.equal(binaryCadenceMismatch(stats, {
    min_frames: 4,
    min_burst_count: 3,
    max_span_ms: 10,
    min_tail_to_sentence_end_ms: 150,
    max_tail_to_sentence_end_ms: 200
  }), "");
});

test("binary cadence assertions reject slow burst and early lifecycle control", () => {
  const stats = {
    receivedFrames: 4,
    binaryBurstCount: 1,
    binarySpanMs: 90,
    tailToSentenceEndMs: 20
  };

  assert.match(binaryCadenceMismatch(stats, { min_burst_count: 3 }), /too low/);
  assert.match(binaryCadenceMismatch(stats, { max_span_ms: 20 }), /span too high/);
  assert.match(binaryCadenceMismatch(stats, { min_tail_to_sentence_end_ms: 100 }), /too low/);
});

test("playback assertions require lossless decode and drain with no capacity overflow", () => {
  const stats = {
    status: "ready",
    receivedFrames: 30,
    decodedFrames: 30,
    playedFrames: 30,
    droppedFrames: 0,
    decodeErrors: 0,
    profileMismatchCount: 0,
    capacityExceededCount: 0,
    queueDelayMs: 0
  };
  const expectations = {
    expected_status: "ready",
    decoded_equals_received: true,
    played_equals_received: true,
    max_dropped_frames: 0,
    max_decode_errors: 0,
    max_profile_mismatch: 0,
    max_capacity_exceeded: 0,
    max_queue_ms: 0
  };

  assert.equal(playbackStatsMismatch(stats, expectations), "");
  assert.match(
    playbackStatsMismatch({ ...stats, capacityExceededCount: 1 }, expectations),
    /capacityExceededCount too high/
  );
  assert.match(
    playbackStatsMismatch({ ...stats, playedFrames: 29 }, expectations),
    /playedFrames mismatch/
  );
});

test("music window metrics survive the 500-event UI cap and exclude prior text hint audio", () => {
  const store = new ProtocolStore();
  const base = Date.now() + 1000;
  store.markBinaryMetricsStart({ tts_type: "music" });
  store.add({
    at: new Date(base).toISOString(),
    direction: "server",
    payload: { type: "tts", state: "start", tts_type: "text" }
  });
  store.add({
    at: new Date(base + 1).toISOString(),
    direction: "server",
    kind: "binary",
    bytes: 99
  });
  store.add({
    at: new Date(base + 2).toISOString(),
    direction: "server",
    payload: { type: "tts", state: "stop", tts_type: "text" }
  });
  store.add({
    at: new Date(base + 100).toISOString(),
    direction: "server",
    payload: { type: "tts", state: "start", tts_type: "music" }
  });

  const windowFrames = [160, 80, 80, 80, 80, 80];
  for (let windowIndex = 0; windowIndex < windowFrames.length; windowIndex += 1) {
    const windowAt = base + 120 + windowIndex * 4800;
    for (let frame = 0; frame < windowFrames[windowIndex]; frame += 1) {
      store.add({
        at: new Date(windowAt).toISOString(),
        direction: "server",
        kind: "binary",
        bytes: 10
      });
    }
  }
  store.add({
    at: new Date(base + 24200).toISOString(),
    direction: "server",
    payload: { type: "tts", state: "sentence_end", tts_type: "music" }
  });
  store.add({
    at: new Date(base + 24201).toISOString(),
    direction: "server",
    payload: { type: "tts", state: "stop", tts_type: "music" }
  });

  assert.equal(store.events.length, 500);
  const stats = store.windowedBinaryCadence({ tts_type: "music", window_gap_ms: 1000 });
  assert.equal(stats.receivedFrames, 560);
  assert.equal(stats.receivedBytes, 5600);
  assert.equal(stats.windowCount, 6);
  assert.deepEqual(stats.windows.map((window) => window.receivedFrames), windowFrames);
  assert.equal(stats.metricsTruncated, false);
  assert.equal(stats.targetLifecycleStarted, true);
  assert.equal(stats.targetLifecycleStopped, true);
  assert.equal(stats.postTtsStopBinary, 0);
  assert.equal(windowedBinaryCadenceMismatch(stats, {
    min_frames: 560,
    min_windows: 6,
    initial_window_min_frames: 150,
    initial_window_max_frames: 170,
    refill_window_min_frames: 70,
    refill_window_max_frames: 90,
    min_refill_gap_ms: 4700,
    max_refill_gap_ms: 4900,
    max_post_tts_stop_binary: 0,
    require_target_lifecycle: true,
    require_target_stop: true
  }), "");

  store.add({
    at: new Date(base + 24202).toISOString(),
    direction: "server",
    kind: "binary",
    bytes: 10
  });
  const lateStats = store.windowedBinaryCadence({ tts_type: "music" });
  assert.match(
    windowedBinaryCadenceMismatch(lateStats, { max_post_tts_stop_binary: 0 }),
    /post-stop binary frames too high/
  );
});

test("playback assertions include negotiated music mode, effective mode, media type, and drain state", () => {
  const stats = {
    musicDeliveryMode: "windowed_burst",
    effectiveDeliveryMode: "windowed_burst",
    ttsType: "music",
    mediaType: "music",
    pendingFrameCount: 0,
    scheduledSourceCount: 0
  };
  const expectations = {
    expected_music_delivery_mode: "windowed_burst",
    expected_effective_delivery_mode: "windowed_burst",
    expected_tts_type: "music",
    expected_media_type: "music",
    pending_empty: true,
    scheduled_empty: true
  };
  assert.equal(playbackStatsMismatch(stats, expectations), "");
  assert.match(
    playbackStatsMismatch({ ...stats, mediaType: "white_noise" }, expectations),
    /media type mismatch/
  );
});

test("paced and one-shot full burst data do not satisfy a multi-window assertion", () => {
  const store = new ProtocolStore();
  const base = Date.now() + 1000;
  store.markBinaryMetricsStart({ tts_type: "music" });
  store.add({
    at: new Date(base).toISOString(),
    direction: "server",
    payload: { type: "tts", state: "start", tts_type: "music" }
  });
  for (let frame = 0; frame < 200; frame += 1) {
    store.add({
      at: new Date(base + 10 + frame * 60).toISOString(),
      direction: "server",
      kind: "binary",
      bytes: 10
    });
  }
  const paced = store.windowedBinaryCadence({ tts_type: "music" });
  assert.equal(paced.windowCount, 1);
  assert.match(
    windowedBinaryCadenceMismatch(paced, { min_window_count: 3 }),
    /window count too low/
  );

  const burst = new ProtocolStore();
  burst.markBinaryMetricsStart({ tts_type: "music" });
  burst.add({
    at: new Date(base).toISOString(),
    direction: "server",
    payload: { type: "tts", state: "start", tts_type: "music" }
  });
  for (let frame = 0; frame < 200; frame += 1) {
    burst.add({
      at: new Date(base + 10).toISOString(),
      direction: "server",
      kind: "binary",
      bytes: 10
    });
  }
  const oneShot = burst.windowedBinaryCadence({ tts_type: "music" });
  assert.equal(oneShot.windowCount, 1);
  assert.match(
    windowedBinaryCadenceMismatch(oneShot, { min_window_count: 3 }),
    /window count too low/
  );
});

test("strict windowed assertion fails when the marker aggregate reaches its hard cap", () => {
  const store = new ProtocolStore();
  const base = Date.now() + 1000;
  store.binaryMetricEventLimit = 2;
  store.markBinaryMetricsStart({ tts_type: "music" });
  store.add({
    at: new Date(base).toISOString(),
    direction: "server",
    payload: { type: "tts", state: "start", tts_type: "music" }
  });
  for (let frame = 0; frame < 3; frame += 1) {
    store.add({
      at: new Date(base + 10 + frame).toISOString(),
      direction: "server",
      kind: "binary",
      bytes: 10
    });
  }
  const stats = store.windowedBinaryCadence({ tts_type: "music" });
  assert.equal(stats.metricsTruncated, true);
  assert.match(windowedBinaryCadenceMismatch(stats, {}), /truncated/);
});

test("burst delivery module registers paced and burst closed-loop scenarios with identical text", async () => {
  const moduleUrl = new URL("../modules/tts-gateway-burst-delivery.json", import.meta.url);
  const registryUrl = new URL("../modules/registry.json", import.meta.url);
  const moduleConfig = JSON.parse(await readFile(moduleUrl, "utf8"));
  const registry = JSON.parse(await readFile(registryUrl, "utf8"));

  assert.ok(registry.modules.some((item) => item.id === moduleConfig.id));
  assert.equal(moduleConfig.scenarios.length, 2);

  const [paced, burst] = moduleConfig.scenarios;
  const pacedText = paced.steps.find((step) => step.action === "send_text")?.text;
  const burstText = burst.steps.find((step) => step.action === "send_text")?.text;
  assert.ok(pacedText);
  assert.equal(burstText, pacedText);

  const pacedProfile = paced.steps.find((step) => step.action === "set_playback_profile")?.profile;
  const burstProfile = burst.steps.find((step) => step.action === "set_playback_profile")?.profile;
  assert.equal(pacedProfile.frame_duration, 60);
  assert.equal(burstProfile.frame_duration, 60);
  assert.equal(pacedProfile.delivery_mode, "paced");
  assert.equal(burstProfile.delivery_mode, "burst");

  for (const scenario of moduleConfig.scenarios) {
    assert.ok(scenario.steps.some((step) => step.action === "reset_playback_stats"));
    const playback = scenario.steps.find((step) => step.action === "expect_playback_stats");
    assert.equal(playback.decoded_equals_received, true);
    assert.equal(playback.played_equals_received, true);
    assert.equal(playback.max_dropped_frames, 0);
    assert.equal(playback.max_decode_errors, 0);
    assert.equal(playback.max_profile_mismatch, 0);
    assert.equal(playback.max_capacity_exceeded, 0);
    assert.equal(playback.expected_status, "ready");
  }

  const burstCadence = burst.steps.find((step) => step.action === "expect_binary_cadence");
  assert.ok(burstCadence.min_burst_count > 0);
  assert.ok(burstCadence.max_span_ms > 0);
  assert.ok(burstCadence.min_tail_to_sentence_end_ms > 0);
});
