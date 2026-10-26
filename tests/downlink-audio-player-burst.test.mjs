import assert from "node:assert/strict";
import test from "node:test";

import { DownlinkAudioPlayer } from "../src/core/downlink-audio-player.js";

globalThis.window = {
  performance: {
    now: () => Date.now()
  }
};

class FakeAudioContext {
  constructor() {
    this.currentTime = 0;
    this.destination = {};
    this.state = "running";
    this.sampleRate = 24000;
  }

  createBuffer(numberOfChannels, length, sampleRate) {
    const channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
    return {
      numberOfChannels,
      length,
      sampleRate,
      duration: length / sampleRate,
      copyToChannel(source, channel) {
        channels[channel].set(source);
      },
      getChannelData(channel) {
        return channels[channel];
      }
    };
  }

  createBufferSource() {
    return {
      buffer: null,
      startedAt: 0,
      connect() {},
      start(at) {
        this.startedAt = at;
      },
      stop() {}
    };
  }
}

function createBurstPlayer() {
  return createPlayer({
    format: "pcm",
    sampleRate: 24000,
    frameDuration: 60,
    deliveryMode: "burst",
    musicDeliveryMode: "paced"
  }, { ttsType: "text" });
}

function createPlayer(profile, lifecycle = {}) {
  const player = new DownlinkAudioPlayer({
    store: null,
    getProfile: () => profile,
    onState: null
  });
  player.context = new FakeAudioContext();
  player.unlocked = true;
  player.status = "ready";
  player.outputGain = { connect() {}, disconnect() {} };
  player.outputChainConnected = true;
  player.handleConnectionHello();
  if (lifecycle.mediaControl) {
    player.handleMediaControl(lifecycle.mediaControl);
  }
  player.handleTtsEvent({
    type: "tts",
    state: "start",
    tts_type: lifecycle.ttsType || "text",
    talk_rounds: lifecycle.talkRound
  });
  return player;
}

function pcm60msFrame() {
  return new ArrayBuffer(24000 * 60 / 1000 * 2);
}

async function enqueueFrames(player, count) {
  for (let i = 0; i < count; i += 1) {
    await player.enqueueFrame(pcm60msFrame());
  }
}

function finishAllSources(player) {
  let guard = 0;
  while (player.sources.size) {
    guard += 1;
    assert.ok(guard < 200, "source drain must terminate");
    const source = player.sources.values().next().value;
    player.context.currentTime = Math.max(
      player.context.currentTime,
      source.startedAt + source.buffer.duration
    );
    source.onended();
  }
}

test("burst playback keeps a bounded scheduled horizon and drains every decoded frame", async () => {
  const player = createBurstPlayer();

  await enqueueFrames(player, 30);

  const buffered = player.stats();
  assert.equal(buffered.deliveryMode, "burst");
  assert.equal(buffered.receivedFrames, 30);
  assert.equal(buffered.decodedFrames, 30);
  assert.equal(buffered.droppedFrames, 0);
  assert.equal(buffered.capacityExceededCount, 0);
  assert.ok(buffered.scheduledLeadMsMax <= player.maxBufferMs + 60 + player.resumeLeadMs);
  assert.ok(buffered.activeSourceCountMax < 30);
  assert.ok(player.pendingBuffers.length > 0);

  player.ttsActive = false;
  finishAllSources(player);

  const drained = player.stats();
  assert.equal(drained.receivedFrames, 30);
  assert.equal(drained.decodedFrames, 30);
  assert.equal(drained.playedFrames, 30);
  assert.equal(drained.scheduledFrames, 30);
  assert.equal(drained.droppedFrames, 0);
  assert.equal(drained.queueDelayMs, 0);
  assert.equal(drained.status, "ready");
  assert.equal(player.pendingBuffers.length, 0);
  assert.equal(player.sources.size, 0);
});

test("burst playback reports hard pending capacity instead of clearing scheduled audio", async () => {
  const player = createBurstPlayer();
  player.maxBufferMs = 1;
  player.maxBurstPendingMs = 120;
  player.initialBufferMs = 60;

  await enqueueFrames(player, 4);

  const stats = player.stats();
  assert.equal(stats.receivedFrames, 4);
  assert.equal(stats.decodedFrames, 4);
  assert.equal(stats.capacityExceededCount, 1);
  assert.equal(stats.droppedFrames, 1);
  assert.equal(stats.lastDropReason, "burst_pending_capacity");
  assert.equal(player.sources.size, 1);
  assert.equal(player.pendingBuffers.length, 2);
});

test("interrupt clears burst scheduled and pending reservoirs", async () => {
  const player = createBurstPlayer();
  await enqueueFrames(player, 30);
  assert.ok(player.sources.size > 0);
  assert.ok(player.pendingBuffers.length > 0);

  player.handleTtsEvent({ type: "tts", state: "stop", reason: "interrupt" });

  assert.equal(player.sources.size, 0);
  assert.equal(player.pendingBuffers.length, 0);
  assert.equal(player.pendingMs, 0);
  assert.equal(player.status, "ready");
});

test("local music uses the negotiated windowed reservoir and isolates current lifecycle stats", async () => {
  const profile = {
    format: "pcm",
    sampleRate: 24000,
    frameDuration: 60,
    deliveryMode: "burst",
    musicDeliveryMode: "windowed_burst"
  };
  const player = createPlayer(profile, { ttsType: "text" });
  await enqueueFrames(player, 2);
  player.ttsActive = false;
  finishAllSources(player);
  player.handleTtsEvent({ type: "tts", state: "stop" });

  player.handleMediaControl({ type: "playmusic", tts_type: "music", talk_rounds: 8 });
  player.handleTtsEvent({ type: "tts", state: "start", tts_type: "music", talk_rounds: 8 });
  await enqueueFrames(player, 30);

  const active = player.stats({ scope: "current_lifecycle" });
  assert.equal(active.scope, "current_lifecycle");
  assert.equal(active.ttsType, "music");
  assert.equal(active.mediaType, "music");
  assert.equal(active.deliveryMode, "burst");
  assert.equal(active.musicDeliveryMode, "windowed_burst");
  assert.equal(active.effectiveDeliveryMode, "windowed_burst");
  assert.equal(active.receivedFrames, 30);
  assert.equal(active.decodedFrames, 30);
  assert.ok(player.sources.size > 0);
  assert.ok(player.pendingBuffers.length > 0);

  player.handleTtsEvent({ type: "tts", state: "stop" });
  finishAllSources(player);
  const drained = player.stats({ scope: "current_lifecycle" });
  assert.equal(drained.playedFrames, 30);
  assert.equal(drained.pendingFrameCount, 0);
  assert.equal(drained.scheduledSourceCount, 0);
  assert.equal(drained.status, "ready");
});

test("white noise and online audio stay paced even when music windowed burst is requested", async () => {
  const profile = {
    format: "pcm",
    sampleRate: 24000,
    frameDuration: 60,
    deliveryMode: "paced",
    musicDeliveryMode: "windowed_burst"
  };
  const whiteNoise = createPlayer(profile, {
    ttsType: "music",
    mediaControl: { type: "playwhitenoise", tts_type: "music", talk_rounds: 2 },
    talkRound: 2
  });
  await enqueueFrames(whiteNoise, 30);
  assert.equal(whiteNoise.stats().mediaType, "white_noise");
  assert.equal(whiteNoise.stats().effectiveDeliveryMode, "paced");
  assert.equal(whiteNoise.stats().scheduledFrames, 30);
  assert.equal(whiteNoise.stats().capacityExceededCount, 0);
  assert.equal(whiteNoise.pendingBuffers.length, 0);

  const online = createPlayer(profile, {
    ttsType: "music",
    mediaControl: {
      type: "playmusic",
      tts_type: "online_audio",
      url: "https://example.invalid/song.mp3",
      talk_rounds: 3
    },
    talkRound: 3
  });
  await enqueueFrames(online, 4);
  assert.equal(online.stats().mediaType, "unknown");
  assert.equal(online.stats().effectiveDeliveryMode, "paced");
});

test("music media correlation rejects stale rounds and freezes the negotiated profile per lifecycle", () => {
  const profile = {
    format: "pcm",
    sampleRate: 24000,
    frameDuration: 60,
    deliveryMode: "paced",
    musicDeliveryMode: "windowed_burst"
  };
  const player = createPlayer(profile, {
    ttsType: "music",
    mediaControl: { type: "playmusic", tts_type: "music", talk_rounds: 5 },
    talkRound: 6
  });
  assert.equal(player.stats().mediaType, "unknown");
  assert.equal(player.stats().effectiveDeliveryMode, "paced");

  player.handleConnectionHello();
  player.handleMediaControl({ type: "playmusic", tts_type: "music", talk_rounds: 7 });
  player.handleTtsEvent({ type: "tts", state: "start", tts_type: "music", talk_rounds: 7 });
  assert.equal(player.stats().effectiveDeliveryMode, "windowed_burst");

  profile.musicDeliveryMode = "paced";
  assert.equal(player.stats().musicDeliveryMode, "windowed_burst");
  assert.equal(player.stats().effectiveDeliveryMode, "windowed_burst");

  player.handleConnectionHello();
  player.handleMediaControl({ type: "playmusic", tts_type: "music", talk_rounds: 8 });
  player.handleTtsEvent({ type: "tts", state: "start", tts_type: "music", talk_rounds: 8 });
  assert.equal(player.stats().musicDeliveryMode, "paced");
  assert.equal(player.stats().effectiveDeliveryMode, "paced");
});
