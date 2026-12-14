import { createWorker } from "./lib/worker.js";
import { t } from "./lib/i18n.js";

const worker = createWorker(chrome);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  worker.handleMessage(message, sender)
    .then(value => sendResponse({ ok: true, value }))
    .catch(error => {
      sendResponse({ ok: false, error: error.message || t("err.operationFailed") });
    });
  return true;
});
