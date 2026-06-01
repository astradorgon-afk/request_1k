const POLL_INTERVAL_MS = 500;

const form = document.querySelector("#testForm");
const targetUrl = document.querySelector("#targetUrl");
const requestsPerMinute = document.querySelector("#requestsPerMinute");
const durationSeconds = document.querySelector("#durationSeconds");
const username = document.querySelector("#username");
const password = document.querySelector("#password");
const loop = document.querySelector("#loop");
const authorized = document.querySelector("#authorized");
const startButton = document.querySelector("#startButton");
const stopButton = document.querySelector("#stopButton");
const state = document.querySelector("#state");
const progress = document.querySelector("#progress");
const progressLabel = document.querySelector("#progressLabel");
const completed = document.querySelector("#completed");
const failed = document.querySelector("#failed");
const inFlight = document.querySelector("#inFlight");
const timeouts = document.querySelector("#timeouts");
const networkErrors = document.querySelector("#networkErrors");
const statusCodes = document.querySelector("#statusCodes");
const message = document.querySelector("#message");

let pollId = null;

const sendMessage = (type, payload = {}) =>
  new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type, payload }, (response) => {
      const runtimeError = chrome.runtime.lastError;

      if (runtimeError) {
        reject(new Error(runtimeError.message));
        return;
      }

      if (!response?.ok) {
        reject(new Error(response?.error ?? "Request failed."));
        return;
      }

      resolve(response.data);
    });
  });

const setMessage = (text, isError = false) => {
  message.textContent = text;
  message.classList.toggle("error", isError);
};

const setControls = (isRunning) => {
  startButton.disabled = isRunning;
  stopButton.disabled = !isRunning;
  targetUrl.disabled = isRunning;
  requestsPerMinute.disabled = isRunning;
  durationSeconds.disabled = isRunning;
  username.disabled = isRunning;
  password.disabled = isRunning;
  loop.disabled = isRunning;
  authorized.disabled = isRunning;
};

const renderStatusCodes = (counts = {}) => {
  const entries = Object.entries(counts)
    .sort(([leftCode], [rightCode]) => Number(leftCode) - Number(rightCode));

  if (entries.length === 0) {
    statusCodes.textContent = "None yet";
    return;
  }

  statusCodes.replaceChildren(
    ...entries.map(([code, count]) => {
      const item = document.createElement("span");
      item.className = "code-chip";
      item.textContent = `${code}: ${count}`;
      return item;
    }),
  );
};

const renderStatus = (status) => {
  const finished = status.completed + status.failed;
  const total = status.total || 0;
  const progressMax = Math.max(total, 1);

  state.textContent = status.state ?? "idle";
  state.className = `pill ${status.state ?? "idle"}`;
  progress.max = progressMax;
  progress.value = Math.min(finished, progressMax);
  progressLabel.textContent = `${finished} / ${total}`;
  completed.textContent = String(status.completed ?? 0);
  failed.textContent = String(status.failed ?? 0);
  inFlight.textContent = String(status.inFlight ?? 0);
  timeouts.textContent = String(status.timeouts ?? 0);
  networkErrors.textContent = String(status.networkErrors ?? 0);
  renderStatusCodes(status.statusCounts);

  setControls(Boolean(status.running));

  if (status.running) {
    const mode = status.loop ? "Looping" : "Running";
    setMessage(`${mode} ${status.requestsPerMinute} request/min in ${status.durationSeconds}s batches.`);
    return;
  }

  if (status.state === "completed") {
    setMessage("Completed.");
    return;
  }

  if (status.state === "stopped") {
    setMessage("Stopped.");
    return;
  }

  if (!message.classList.contains("error")) {
    setMessage("");
  }
};

const pollStatus = async () => {
  try {
    const status = await sendMessage("status");
    renderStatus(status);
    stopPollingIfIdle(status);
  } catch (error) {
    setMessage(error instanceof Error ? error.message : "Could not read status.", true);
  }
};

const startPolling = () => {
  if (pollId) {
    return;
  }

  pollId = setInterval(() => {
    void pollStatus();
  }, POLL_INTERVAL_MS);
};

const stopPollingIfIdle = (status) => {
  if (status?.running || !pollId) {
    return;
  }

  clearInterval(pollId);
  pollId = null;
};

const getFormPayload = () => ({
  targetUrl: targetUrl.value,
  requestsPerMinute: requestsPerMinute.value,
  durationSeconds: durationSeconds.value,
  username: username.value,
  password: password.value,
  loop: loop.checked,
});

const populateTargetFromActiveTab = async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const url = new URL(tab?.url ?? "");

    if (["http:", "https:"].includes(url.protocol)) {
      targetUrl.value = url.href;
    }
  } catch (_error) {
    targetUrl.value = "";
  }
};

form.addEventListener("submit", async (event) => {
  event.preventDefault();

  if (!authorized.checked) {
    setMessage("Confirm authorization before starting.", true);
    return;
  }

  try {
    setMessage("");
    const status = await sendMessage("start", getFormPayload());
    renderStatus(status);
    startPolling();
  } catch (error) {
    setMessage(error instanceof Error ? error.message : "Could not start.", true);
  }
});

stopButton.addEventListener("click", async () => {
  try {
    const status = await sendMessage("stop");
    renderStatus(status);
    stopPollingIfIdle(status);
  } catch (error) {
    setMessage(error instanceof Error ? error.message : "Could not stop.", true);
  }
});

document.addEventListener("DOMContentLoaded", async () => {
  await populateTargetFromActiveTab();
  const status = await sendMessage("status");
  renderStatus(status);

  if (status.running) {
    startPolling();
  }
});
