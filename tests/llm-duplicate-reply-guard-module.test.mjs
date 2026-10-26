import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const moduleUrl = new URL("../modules/llm-duplicate-reply-guard.json", import.meta.url);
const registryUrl = new URL("../modules/registry.json", import.meta.url);

test("duplicate reply guard module registers four isolated strict scenarios", async () => {
  const manifest = JSON.parse(await readFile(moduleUrl, "utf8"));
  const registry = JSON.parse(await readFile(registryUrl, "utf8"));

  assert.ok(registry.modules.some((entry) =>
    entry.id === manifest.id && entry.path === "./modules/llm-duplicate-reply-guard.json"
  ));
  assert.deepEqual(
    manifest.scenarios.map((scenario) => scenario.id),
    [
      "module.llm-think-close-duplicate-single-audio",
      "module.llm-think-close-shared-prefix-divergence-preserved",
      "module.llm-empty-name-tool-single-reply",
      "module.llm-normal-repeated-phrase-preserved"
    ]
  );

  const fixtureNames = new Set();
  for (const scenario of manifest.scenarios) {
    assert.equal(scenario.stability, "strict");
    assert.equal(scenario.auto_connect, false);
    const connect = scenario.steps.find((step) => step.action === "connect_ws");
    assert.equal(connect?.path, "/test");
    assert.ok(connect?.query?.llm_stream_fixture);
    assert.ok(!fixtureNames.has(connect.query.llm_stream_fixture));
    fixtureNames.add(connect.query.llm_stream_fixture);
    assert.ok(scenario.steps.some((step) =>
      step.action === "wait_ws" && step.type === "tts" && step.state === "stop" && step.reason === "complete"
    ));
    assert.equal(scenario.steps.at(-1)?.action, "disconnect");
  }

  assert.deepEqual(
    [...fixtureNames],
    [
      "think_close_duplicate_reply",
      "think_close_shared_prefix_divergence",
      "empty_name_tool_call",
      "normal_repeated_phrase"
    ]
  );
  assert.match(manifest.description, /Provider SSE/u);
  assert.match(manifest.description, /未触发/u);
});

test("duplicate reply guard assertions distinguish suppression from ordinary repetition", async () => {
  const manifest = JSON.parse(await readFile(moduleUrl, "utf8"));
  const [thinking, divergent, malformed, ordinary] = manifest.scenarios;

  const thinkingLogs = thinking.steps.find((step) => step.action === "log_expect")?.keywords ?? [];
  assert.ok(thinkingLogs.includes("unexpected_close_count=1"));
  assert.ok(thinkingLogs.includes("suppressed_replay_runes=5"));
  assert.ok(thinking.steps.some((step) =>
    step.action === "expect_no_ws" && step.type === "tts" && step.state === "sentence_start"
  ));

  const divergentStarts = divergent.steps.filter((step) =>
    step.action === "wait_ws" && step.type === "tts" && step.state === "sentence_start"
  );
  assert.deepEqual(
    divergentStarts.map((step) => step.payload_text_contains),
    ["天气晴朗。", "天气转阴。"]
  );
  const divergentLogs = divergent.steps.find((step) => step.action === "log_expect")?.keywords ?? [];
  assert.ok(divergentLogs.includes("unexpected_close_count=1"));
  assert.ok(divergentLogs.includes("suppressed_replay_runes=0"));
  const divergentPersistenceLogs = divergent.steps.find((step) => step.action === "log_expect")?.any_keywords ?? [];
  assert.deepEqual(
    divergentPersistenceLogs,
    ["assistant_store_policy", "speculative|promote_assistant_to_durable"]
  );

  const malformedLogs = malformed.steps.find((step) => step.action === "log_expect")?.keywords ?? [];
  assert.ok(malformedLogs.includes("reason=empty_name"));
  assert.ok(malformedLogs.includes("action=keep_reply"));

  const ordinaryStarts = ordinary.steps.filter((step) =>
    step.action === "wait_ws" && step.type === "tts" && step.state === "sentence_start"
  );
  assert.deepEqual(
    ordinaryStarts.map((step) => step.payload_text_contains),
    ["请保留，", "请保留！"]
  );
});
