export class ProtocolStore {
  constructor() {
    this.events = [];
    this.listeners = new Set();
    this.lastTtsStopAt = "";
    this.postTtsStopBinary = 0;
    this.binaryMetricStartAt = 0;
    this.binaryMetricTargetTtsType = "";
    this.binaryMetricEvents = [];
    this.binaryMetricSentenceEnds = [];
    this.binaryMetricsTruncated = false;
    this.binaryMetricEventLimit = 100000;
    this.binaryMetricTargetStarted = false;
    this.binaryMetricTargetStopped = false;
    this.binaryMetricPostStopBinary = 0;
    this.activeTtsType = "";
  }

  add(event) {
    const normalized = normalizeEvent(event);
    const isServerTts = normalized.direction === "server" && normalized.payload?.type === "tts";
    const ttsState = isServerTts ? String(normalized.payload?.state || "") : "";
    if (isServerTts && (ttsState === "start" || ttsState === "sentence_start")) {
      const announcedType = normalizeTtsType(normalized.payload?.tts_type);
      if (announcedType) this.activeTtsType = announcedType;
      if (this.binaryMetricTargetTtsType && this.activeTtsType === this.binaryMetricTargetTtsType && ttsState === "start") {
        this.binaryMetricTargetStarted = true;
        this.binaryMetricTargetStopped = false;
        this.binaryMetricPostStopBinary = 0;
      }
    }
    if (isServerTts && ttsState === "sentence_end" && this.activeTtsType === this.binaryMetricTargetTtsType) {
      this.recordBinaryMetricSentenceEnd(normalized);
    }
    if (isServerTts && ttsState === "stop") {
      this.lastTtsStopAt = normalized.at;
      const stoppedType = normalizeTtsType(normalized.payload?.tts_type) || this.activeTtsType;
      if (this.binaryMetricTargetTtsType && stoppedType === this.binaryMetricTargetTtsType) {
        this.binaryMetricTargetStopped = true;
      }
    }
    if (normalized.direction === "server" && normalized.kind === "binary") {
      normalized.ttsType = this.activeTtsType;
      if (this.lastTtsStopAt) {
        normalized.afterTtsStop = true;
        this.postTtsStopBinary += 1;
      }
      if (this.binaryMetricTargetTtsType && normalized.ttsType === this.binaryMetricTargetTtsType) {
        if (this.binaryMetricTargetStopped) this.binaryMetricPostStopBinary += 1;
        this.recordBinaryMetricEvent(normalized);
      }
    }
    this.events.unshift(normalized);
    if (this.events.length > 500) {
      this.events.length = 500;
    }
    for (const listener of this.listeners) {
      listener(normalized, this.events);
    }
    if (normalized.binaryPayload) {
      normalized.binaryPayload = null;
    }
    return normalized;
  }

  clear() {
    this.events = [];
    this.lastTtsStopAt = "";
    this.postTtsStopBinary = 0;
    this.binaryMetricStartAt = 0;
    this.binaryMetricTargetTtsType = "";
    this.binaryMetricEvents = [];
    this.binaryMetricSentenceEnds = [];
    this.binaryMetricsTruncated = false;
    this.binaryMetricTargetStarted = false;
    this.binaryMetricTargetStopped = false;
    this.binaryMetricPostStopBinary = 0;
    this.activeTtsType = "";
    for (const listener of this.listeners) {
      listener(null, this.events);
    }
  }

  markBinaryMetricsStart(options = {}) {
    this.binaryMetricStartAt = Date.now();
    this.binaryMetricTargetTtsType = normalizeTtsType(options.ttsType || options.tts_type);
    this.binaryMetricEvents = [];
    this.binaryMetricSentenceEnds = [];
    this.binaryMetricsTruncated = false;
    this.binaryMetricTargetStarted = false;
    this.binaryMetricTargetStopped = false;
    this.binaryMetricPostStopBinary = 0;
  }

  recordBinaryMetricEvent(event) {
    if (this.binaryMetricEvents.length >= this.binaryMetricEventLimit) {
      this.binaryMetricsTruncated = true;
      return;
    }
    this.binaryMetricEvents.push({
      at: event.at,
      bytes: Number(event.bytes || 0),
      direction: event.direction,
      ttsType: event.ttsType
    });
  }

  recordBinaryMetricSentenceEnd(event) {
    if (this.binaryMetricSentenceEnds.length >= this.binaryMetricEventLimit) {
      this.binaryMetricsTruncated = true;
      return;
    }
    this.binaryMetricSentenceEnds.push({ at: event.at });
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  summary() {
    const summary = this.events.reduce(
      (acc, event) => {
        acc.total += 1;
        if (event.direction === "server") acc.server += 1;
        if (event.kind === "binary") {
          acc.binary += 1;
          if (event.direction === "server") {
            acc.inboundBinary += 1;
            acc.inboundBytes += event.bytes || 0;
          }
          if (event.direction === "client") {
            acc.outboundBinary += 1;
            acc.outboundBytes += event.bytes || 0;
          }
        }
        return acc;
      },
      { total: 0, server: 0, binary: 0, inboundBinary: 0, outboundBinary: 0, inboundBytes: 0, outboundBytes: 0, postTtsStopBinary: this.postTtsStopBinary }
    );
    summary.binary_cadence = this.binaryCadence();
    return summary;
  }

  binaryCadence(options = {}) {
    const direction = options.direction || "server";
    const targetFrameMs = Number(options.targetFrameMs || options.target_frame_ms || 0);
    const sinceMs = Number(options.sinceMs || options.since_ms || this.binaryMetricStartAt || 0);
    const burstThresholdMs = Number(options.burstThresholdMs || options.burst_threshold_ms || Math.max(8, targetFrameMs ? targetFrameMs / 3 : 0));
    const targetTtsType = normalizeTtsType(options.ttsType || options.tts_type || this.binaryMetricTargetTtsType);

    const inWindow = (event) => {
      const timestamp = Date.parse(event.at || "");
      return Number.isFinite(timestamp) && (!sinceMs || timestamp >= sinceMs);
    };

    const useMetricAggregate = Boolean(
      targetTtsType &&
      this.binaryMetricTargetTtsType === targetTtsType &&
      direction === "server"
    );
    const binaryEvents = (useMetricAggregate ? this.binaryMetricEvents : this.events)
      .filter((event) =>
        event.direction === direction &&
        (useMetricAggregate || event.kind === "binary") &&
        (!targetTtsType || normalizeTtsType(event.ttsType) === targetTtsType) &&
        inWindow(event)
      )
      .slice()
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

    const intervals = [];
    for (let i = 1; i < binaryEvents.length; i++) {
      intervals.push(Date.parse(binaryEvents[i].at) - Date.parse(binaryEvents[i - 1].at));
    }

    const sorted = intervals.slice().sort((a, b) => a - b);
    const burstCount = burstThresholdMs > 0 ? intervals.filter((value) => value < burstThresholdMs).length : 0;
    const binarySpanMs = binaryEvents.length > 1
      ? Date.parse(binaryEvents.at(-1).at) - Date.parse(binaryEvents[0].at)
      : 0;
    const receivedBytes = binaryEvents.reduce((sum, event) => sum + Number(event.bytes || 0), 0);

    const sentenceEnds = (useMetricAggregate ? this.binaryMetricSentenceEnds : this.events)
      .filter((event) =>
        (useMetricAggregate || (event.direction === "server" && event.payload?.type === "tts" && event.payload?.state === "sentence_end")) &&
        inWindow(event)
      )
      .slice()
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const lastSentenceEnd = sentenceEnds[sentenceEnds.length - 1];
    let tailToSentenceEndMs = null;
    if (lastSentenceEnd && binaryEvents.length) {
      const sentenceEndAt = Date.parse(lastSentenceEnd.at);
      const previousBinary = binaryEvents.filter((event) => Date.parse(event.at) <= sentenceEndAt).at(-1);
      if (previousBinary) {
        tailToSentenceEndMs = sentenceEndAt - Date.parse(previousBinary.at);
      }
    }

    return {
      direction,
      sinceMs,
      ttsType: targetTtsType,
      targetFrameMs,
      burstThresholdMs,
      receivedFrames: binaryEvents.length,
      receivedBytes,
      binarySpanMs,
      binaryFrameIntervalsMs: intervals,
      binaryFrameIntervalCount: intervals.length,
      binaryFrameIntervalMinMs: sorted.length ? sorted[0] : null,
      binaryFrameIntervalP50Ms: percentile(sorted, 0.5),
      binaryFrameIntervalP90Ms: percentile(sorted, 0.9),
      binaryFrameIntervalMaxMs: sorted.length ? sorted[sorted.length - 1] : null,
      binaryBurstCount: burstCount,
      tailToSentenceEndMs,
      metricsTruncated: useMetricAggregate && this.binaryMetricsTruncated,
      targetLifecycleStarted: useMetricAggregate && this.binaryMetricTargetStarted,
      targetLifecycleStopped: useMetricAggregate && this.binaryMetricTargetStopped,
      postTtsStopBinary: useMetricAggregate ? this.binaryMetricPostStopBinary : this.postTtsStopBinary
    };
  }

  windowedBinaryCadence(options = {}) {
    const cadence = this.binaryCadence(options);
    const windowGapThresholdMs = Number(
      options.windowGapThresholdMs ||
      options.window_gap_threshold_ms ||
      options.windowGapMs ||
      options.window_gap_ms ||
      3000
    );
    const events = this.metricBinaryEvents(options)
      .slice()
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const windows = [];
    for (const event of events) {
      const atMs = Date.parse(event.at);
      const previous = windows.at(-1);
      if (!previous || atMs - previous.endedAtMs >= windowGapThresholdMs) {
        windows.push({
          index: windows.length,
          startedAtMs: atMs,
          endedAtMs: atMs,
          receivedFrames: 1,
          receivedBytes: Number(event.bytes || 0),
          gapFromPreviousMs: previous ? atMs - previous.endedAtMs : null
        });
        continue;
      }
      previous.endedAtMs = atMs;
      previous.receivedFrames += 1;
      previous.receivedBytes += Number(event.bytes || 0);
    }
    const normalizedWindows = windows.map((window) => ({
      index: window.index,
      startedAt: new Date(window.startedAtMs).toISOString(),
      endedAt: new Date(window.endedAtMs).toISOString(),
      spanMs: window.endedAtMs - window.startedAtMs,
      receivedFrames: window.receivedFrames,
      receivedBytes: window.receivedBytes,
      gapFromPreviousMs: window.gapFromPreviousMs
    }));
    return {
      ...cadence,
      windowGapThresholdMs,
      windowCount: windows.length,
      refillGapCount: Math.max(0, normalizedWindows.length - 1),
      refillGapsMs: normalizedWindows.slice(1).map((window) => window.gapFromPreviousMs),
      windowFrameCounts: normalizedWindows.map((window) => window.receivedFrames),
      initialWindowFrameCount: normalizedWindows[0]?.receivedFrames || 0,
      refillWindowFrameCounts: normalizedWindows.slice(1).map((window) => window.receivedFrames),
      windows: normalizedWindows
    };
  }

  metricBinaryEvents(options = {}) {
    const direction = options.direction || "server";
    const sinceMs = Number(options.sinceMs || options.since_ms || this.binaryMetricStartAt || 0);
    const targetTtsType = normalizeTtsType(options.ttsType || options.tts_type || this.binaryMetricTargetTtsType);
    const useMetricAggregate = Boolean(
      targetTtsType &&
      this.binaryMetricTargetTtsType === targetTtsType &&
      direction === "server"
    );
    return (useMetricAggregate ? this.binaryMetricEvents : this.events).filter((event) => {
      if (event.direction !== direction) return false;
      if (!useMetricAggregate && event.kind !== "binary") return false;
      if (targetTtsType && normalizeTtsType(event.ttsType) !== targetTtsType) return false;
      const timestamp = Date.parse(event.at || "");
      return Number.isFinite(timestamp) && (!sinceMs || timestamp >= sinceMs);
    });
  }
}

function percentile(sortedValues, ratio) {
  if (!sortedValues.length) return null;
  const index = Math.min(sortedValues.length - 1, Math.max(0, Math.floor((sortedValues.length - 1) * ratio)));
  return sortedValues[index];
}

export function normalizeEvent(event) {
  const providedAt = Date.parse(event.at || "");
  const now = Number.isFinite(providedAt) ? new Date(providedAt) : new Date();
  const originalPayload = event.payload ?? null;
  const binaryPayload = originalPayload instanceof ArrayBuffer || originalPayload instanceof Blob ? originalPayload : null;
  const payload = binaryPayload ? null : originalPayload;
  const kind = event.kind ?? (binaryPayload ? "binary" : inferKind(payload));
  const normalized = {
    id: `${now.getTime()}-${Math.random().toString(16).slice(2)}`,
    at: now.toISOString(),
    direction: event.direction ?? "system",
    kind,
    type: event.type ?? inferType(payload, kind),
    label: event.label ?? "",
    payload,
    bytes: event.bytes ?? 0,
    error: event.error ?? ""
  };
  const connectionAttemptId = Number(event.connection_attempt_id || 0);
  if (Number.isInteger(connectionAttemptId) && connectionAttemptId > 0) {
    normalized.connection_attempt_id = connectionAttemptId;
  }
  if (binaryPayload) {
    Object.defineProperty(normalized, "binaryPayload", {
      value: binaryPayload,
      enumerable: false,
      writable: true
    });
  }
  return normalized;
}

function normalizeTtsType(value) {
  return String(value || "").trim().toLowerCase();
}

export function eventText(event) {
  if (!event) return "";
  if (event.error) return event.error;
  if (event.kind === "binary") return `${event.bytes} bytes`;
  if (typeof event.payload === "string") return event.payload;
  if (!event.payload) return event.label || event.type;
  if (event.payload.text) return event.payload.text;
  if (event.payload.message) return event.payload.message;
  if (event.payload.state) return `${event.payload.type || event.type}:${event.payload.state}`;
  try {
    return JSON.stringify(event.payload);
  } catch {
    return String(event.payload);
  }
}

function inferKind(payload) {
  if (payload instanceof ArrayBuffer || payload instanceof Blob) return "binary";
  if (payload && typeof payload === "object") return "json";
  return "text";
}

function inferType(payload, kind) {
  if (kind === "binary") return "audio";
  if (payload && typeof payload === "object" && payload.type) return payload.type;
  return kind;
}
