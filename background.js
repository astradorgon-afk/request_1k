const REQUEST_TIMEOUT_MS = 5_000;
const MAX_REQUESTS_PER_MINUTE = 12000;
const MAX_DURATION_SECONDS = 43200000;

let activeRun = null;

const emptyStatus = () => ({
  running: false,
  state: "idle",
  targetUrl: "",
  requestsPerMinute: 0,
  durationSeconds: 0,
  total: 0,
  completed: 0,
  failed: 0,
  pending: 0,
  inFlight: 0,
  statusCounts: {},
  timeouts: 0,
  networkErrors: 0,
  loop: false,
  startedAt: null,
  finishedAt: null,
});

const parseTargetUrl = (value) => {
  const url = new URL(String(value ?? "").trim());

  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("Use an http or https URL.");
  }

  return url.href;
};

const readInteger = (value, { min, max, label }) => {
  const parsedValue = Number(value);

  if (!Number.isFinite(parsedValue)) {
    throw new Error(`${label} must be a number.`);
  }

  const integerValue = Math.round(parsedValue);

  if (integerValue < min || integerValue > max) {
    throw new Error(`${label} must be between ${min} and ${max}.`);
  }

  return integerValue;
};

const normalizeConfig = (payload) => ({
  targetUrl: parseTargetUrl(payload?.targetUrl),
  requestsPerMinute: readInteger(payload?.requestsPerMinute, {
    min: 1,
    max: MAX_REQUESTS_PER_MINUTE,
    label: "Requests per minute",
  }),
  durationSeconds: readInteger(payload?.durationSeconds, {
    min: 1,
    max: MAX_DURATION_SECONDS,
    label: "Duration",
  }),
  username: String(payload?.username ?? "").trim(),
  password: String(payload?.password ?? ""),
  loop: Boolean(payload?.loop),
});

const encodeBasicAuth = (username, password) => {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  const binaryValue = Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");

  return `Basic ${btoa(binaryValue)}`;
};

const buildHeaders = ({ username, password }) => {
  if (!username && !password) {
    return {};
  }

  return {
    Authorization: encodeBasicAuth(username, password),
  };
};

const getStatus = () => {
  if (!activeRun) {
    return emptyStatus();
  }

  return {
    running: activeRun.running,
    state: activeRun.state,
    targetUrl: activeRun.targetUrl,
    requestsPerMinute: activeRun.requestsPerMinute,
    durationSeconds: activeRun.durationSeconds,
    total: activeRun.total,
    completed: activeRun.completed,
    failed: activeRun.failed,
    pending: activeRun.timers.size,
    inFlight: activeRun.controllers.size,
    statusCounts: { ...activeRun.statusCounts },
    timeouts: activeRun.timeouts,
    networkErrors: activeRun.networkErrors,
    loop: activeRun.loop,
    startedAt: activeRun.startedAt,
    finishedAt: activeRun.finishedAt,
  };
};

const scheduleBatch = (run) => {
  if (run !== activeRun || !run.running) {
    return;
  }

  run.batchStartedAt = Date.now();
  run.total += run.batchSize;

  for (let index = 0; index < run.batchSize; index += 1) {
    const timerId = setTimeout(() => {
      run.timers.delete(timerId);
      void sendRequest(run.config, run);
    }, Math.round(index * run.intervalMs));

    run.timers.add(timerId);
  }
};

const finishIfComplete = (run) => {
  if (run !== activeRun || !run.running) {
    return;
  }

  const settled = run.completed + run.failed;

  if (settled < run.total || run.controllers.size !== 0 || run.timers.size !== 0) {
    return;
  }

  if (run.loop) {
    const elapsedMs = Date.now() - run.batchStartedAt;
    const delayMs = Math.max(0, run.durationSeconds * 1_000 - elapsedMs);
    const timerId = setTimeout(() => {
      run.timers.delete(timerId);
      scheduleBatch(run);
    }, delayMs);

    run.timers.add(timerId);
    return;
  }

  run.running = false;
  run.state = "completed";
  run.finishedAt = Date.now();
};

const recordFailure = (run) => {
  if (run === activeRun && run.running) {
    run.failed += 1;
  }
};

const recordStatusCode = (run, statusCode) => {
  if (run !== activeRun || !run.running) {
    return;
  }

  const key = String(statusCode);
  run.statusCounts[key] = (run.statusCounts[key] ?? 0) + 1;
};

const recordTimeout = (run) => {
  if (run === activeRun && run.running) {
    run.timeouts += 1;
    run.failed += 1;
  }
};

const recordNetworkError = (run) => {
  if (run === activeRun && run.running) {
    run.networkErrors += 1;
    run.failed += 1;
  }
};

const sendRequest = async (config, run) => {
  if (run !== activeRun || !run.running) {
    return;
  }

  const controller = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT_MS);

  run.controllers.add(controller);

  try {
    const response = await fetch(config.targetUrl, {
      cache: "no-store",
      credentials: "omit",
      headers: buildHeaders(config),
      method: "GET",
      signal: controller.signal,
    });

    if (response.body) {
      await response.body.cancel();
    }

    if (run !== activeRun || !run.running) {
      return;
    }

    recordStatusCode(run, response.status);

    if (response.ok) {
      run.completed += 1;
    } else {
      recordFailure(run);
    }
  } catch (error) {
    if (error?.name === "AbortError" && timedOut) {
      recordTimeout(run);
    } else {
      recordNetworkError(run);
    }
  } finally {
    clearTimeout(timeoutId);
    run.controllers.delete(controller);
    finishIfComplete(run);
  }
};

const stopRun = () => {
  if (!activeRun || !activeRun.running) {
    return getStatus();
  }

  for (const timerId of activeRun.timers) {
    clearTimeout(timerId);
  }

  for (const controller of activeRun.controllers) {
    controller.abort();
  }

  activeRun.timers.clear();
  activeRun.running = false;
  activeRun.state = "stopped";
  activeRun.finishedAt = Date.now();

  return getStatus();
};

const startRun = (payload) => {
  if (activeRun?.running) {
    throw new Error("A test is already running.");
  }

  const config = normalizeConfig(payload);
  const batchSize = Math.max(
    1,
    Math.round((config.requestsPerMinute * config.durationSeconds) / 60),
  );
  const intervalMs = 60_000 / config.requestsPerMinute;

  activeRun = {
    running: true,
    state: config.loop ? "looping" : "running",
    targetUrl: config.targetUrl,
    requestsPerMinute: config.requestsPerMinute,
    durationSeconds: config.durationSeconds,
    total: 0,
    batchSize,
    config,
    completed: 0,
    failed: 0,
    statusCounts: {},
    timeouts: 0,
    networkErrors: 0,
    loop: config.loop,
    intervalMs,
    batchStartedAt: null,
    timers: new Set(),
    controllers: new Set(),
    startedAt: Date.now(),
    finishedAt: null,
  };

  scheduleBatch(activeRun);

  return getStatus();
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  try {
    if (message?.type === "start") {
      sendResponse({ ok: true, data: startRun(message.payload) });
      return false;
    }

    if (message?.type === "stop") {
      sendResponse({ ok: true, data: stopRun() });
      return false;
    }

    if (message?.type === "status") {
      sendResponse({ ok: true, data: getStatus() });
      return false;
    }

    sendResponse({ ok: false, error: "Unknown message type." });
  } catch (error) {
    sendResponse({
      ok: false,
      error: error instanceof Error ? error.message : "Unexpected extension error.",
    });
  }

  return false;
});
