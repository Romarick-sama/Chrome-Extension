// Erreurs dues à la connexion : on relance.
const NETWORK_ERRORS = new Set([
  "NETWORK_FAILED",
  "NETWORK_TIMEOUT",
  "NETWORK_DISCONNECTED",
  "NETWORK_SERVER_DOWN"
]);

// Erreurs qui peuvent suivre une coupure (reprise refusée, fichier tronqué) :
// on relance seulement si le téléchargement était déjà suivi.
const FOLLOWUP_ERRORS = new Set([
  "SERVER_NO_RANGE",
  "SERVER_CONTENT_LENGTH_MISMATCH"
]);

const ALARM = "relance-telechargements";
const RETRY_EVERY_MINUTES = 0.5;
const SCAN_MAX_AGE_HOURS = 48;

let queue = Promise.resolve();
function withLock(fn) {
  queue = queue.then(fn).catch((e) => console.error(e));
  return queue;
}

async function getTracked() {
  const { tracked = [] } = await chrome.storage.local.get("tracked");
  return new Set(tracked);
}

async function saveTracked(tracked) {
  await chrome.storage.local.set({ tracked: [...tracked] });
  const n = tracked.size;
  await chrome.action.setBadgeText({ text: n ? String(n) : "" });
  await chrome.action.setBadgeBackgroundColor({ color: "#d97706" });
}

function isRetryable(error, alreadyTracked) {
  return NETWORK_ERRORS.has(error) || (alreadyTracked && FOLLOWUP_ERRORS.has(error));
}

async function ensureAlarm() {
  const alarm = await chrome.alarms.get(ALARM);
  if (!alarm) {
    await chrome.alarms.create(ALARM, { periodInMinutes: RETRY_EVERY_MINUTES });
  }
}

async function restartFromScratch(item) {
  const url = item.finalUrl || item.url;
  if (!url || url.startsWith("blob:")) return null;

  const name = (item.filename || "").split(/[\\/]/).pop();
  const options = { url, conflictAction: "uniquify" };
  if (name) options.filename = name;

  try {
    const newId = await chrome.downloads.download(options);
    try {
      await chrome.downloads.erase({ id: item.id });
    } catch {}
    return newId;
  } catch (e) {
    console.warn("Impossible de relancer", url, e);
    return null;
  }
}

async function retryAll() {
  if (!navigator.onLine) return;

  const tracked = await getTracked();

  const since = new Date(Date.now() - SCAN_MAX_AGE_HOURS * 3600 * 1000).toISOString();
  const interrupted = await chrome.downloads.search({ state: "interrupted", startedAfter: since });
  for (const item of interrupted) {
    if (NETWORK_ERRORS.has(item.error)) tracked.add(item.id);
  }

  for (const id of [...tracked]) {
    const [item] = await chrome.downloads.search({ id });

    if (!item || item.state === "complete") {
      tracked.delete(id);
      continue;
    }
    if (item.state === "in_progress") continue;

    if (!isRetryable(item.error, true)) {
      tracked.delete(id);
      continue;
    }

    if (item.canResume) {
      try {
        await chrome.downloads.resume(id);
        continue;
      } catch {}
    }

    const newId = await restartFromScratch(item);
    if (newId !== null) {
      tracked.delete(id);
      tracked.add(newId);
    }
  }

  await saveTracked(tracked);
}

chrome.downloads.onChanged.addListener((delta) => {
  const state = delta.state?.current;
  if (state !== "interrupted" && state !== "complete") return;

  withLock(async () => {
    const tracked = await getTracked();

    if (state === "complete") {
      if (tracked.delete(delta.id)) await saveTracked(tracked);
      return;
    }

    let error = delta.error?.current;
    if (!error) {
      const [item] = await chrome.downloads.search({ id: delta.id });
      error = item?.error;
    }

    if (isRetryable(error, tracked.has(delta.id))) {
      tracked.add(delta.id);
    } else {
      tracked.delete(delta.id);
    }
    await saveTracked(tracked);
    await ensureAlarm();
  });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) withLock(retryAll);
});

self.addEventListener("online", () => withLock(retryAll));

chrome.runtime.onInstalled.addListener(() => {
  ensureAlarm();
  withLock(retryAll);
});

chrome.runtime.onStartup.addListener(() => {
  ensureAlarm();
  withLock(retryAll);
});

ensureAlarm();
