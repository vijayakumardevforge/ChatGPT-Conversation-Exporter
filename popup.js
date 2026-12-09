(() => {
  const titleEl = document.getElementById("conv-title");
  const countEl = document.getElementById("msg-count");
  const exportBtn = document.getElementById("export-btn");
  const statusEl = document.getElementById("status-msg");
  const warningEl = document.getElementById("warning-msg");

  const EXPECTED_VERSION = 7;
  let activeTabId = null;
  let pollTimer = null;

  function showStatus(text, type) {
    statusEl.textContent = text;
    statusEl.className = "status " + type;
  }

  function clearStatus() {
    statusEl.textContent = "";
    statusEl.className = "status hidden";
  }

  function showWarning(text) {
    if (!text) {
      warningEl.textContent = "";
      warningEl.className = "warning hidden";
      return;
    }
    warningEl.textContent = text;
    warningEl.className = "warning";
  }

  function isSupportedUrl(rawUrl) {
    if (!rawUrl) return false;
    try {
      const parsed = new URL(rawUrl);
      return (
        parsed.protocol === "https:" &&
        parsed.hostname === "chatgpt.com" &&
        /^\/(c|share)\/[^/]+/.test(parsed.pathname)
      );
    } catch {
      return false;
    }
  }

  function sanitizeFilename(rawTitle) {
    let cleaned = (rawTitle || "")
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^[.\s]+|[.\s]+$/g, "");

    if (!cleaned) {
      cleaned = "ChatGPT_Conversation";
    }
    if (cleaned.length > 100) {
      cleaned = cleaned.slice(0, 100).trim();
    }
    return cleaned + ".txt";
  }

  function formatExportDate(date) {
    return date.toLocaleString(undefined, {
      year: "numeric",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit"
    });
  }

  function buildTxtContent(data) {
    const lines = [
      "CHATGPT CONVERSATION EXPORT",
      "",
      "Title: " + data.title,
      "Export Date: " + formatExportDate(new Date())
    ];

    if (data.partialLoaded) {
      lines.push("Note: " + data.partialNote);
    }

    lines.push("", "----------------------------------------");

    for (const msg of data.messages) {
      lines.push("", msg.role + ":", msg.content, "", "----------------------------------------");
    }

    return lines.join("\n") + "\n";
  }

  async function sendTabMessage(tabId, payload) {
    try {
      const res = await chrome.tabs.sendMessage(tabId, payload);
      if (res && res.extractorVersion === EXPECTED_VERSION) {
        return res;
      }
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["content.js"]
      });
      return await chrome.tabs.sendMessage(tabId, payload);
    } catch (err) {
      const msg = err && err.message ? err.message : "";
      if (msg.includes("Receiving end does not exist")) {
        await chrome.scripting.executeScript({
          target: { tabId },
          files: ["content.js"]
        });
        return await chrome.tabs.sendMessage(tabId, payload);
      }
      throw err;
    }
  }

  function downloadTxtFile(filename, content) {
    return new Promise((resolve, reject) => {
      const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
      const blobUrl = URL.createObjectURL(blob);

      chrome.downloads.download(
        {
          url: blobUrl,
          filename,
          saveAs: false
        },
        (downloadId) => {
          setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);
          if (chrome.runtime.lastError || !downloadId) {
            reject(
              new Error(
                (chrome.runtime.lastError && chrome.runtime.lastError.message) ||
                  "Download failed."
              )
            );
            return;
          }
          resolve(downloadId);
        }
      );
    });
  }

  async function finishDownload(data) {
    const filename = sanitizeFilename(data.title);
    const txtContent = buildTxtContent(data);
    await downloadTxtFile(filename, txtContent);

    titleEl.textContent = data.title;
    titleEl.title = data.title;
    countEl.textContent =
      data.totalCount + " (" + data.userCount + " user, " + data.assistantCount + " ChatGPT)";
    countEl.classList.remove("muted");

    if (data.partialLoaded) {
      showStatus(
        "Exported " + data.totalCount + ' messages to "' + filename + '".',
        "success"
      );
      showWarning(data.partialNote);
    } else {
      showStatus(
        "Exported full chat (" + data.totalCount + ' messages) to "' + filename + '".',
        "success"
      );
    }
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  async function pollExportProgress() {
    if (!activeTabId) return;
    try {
      const st = await sendTabMessage(activeTabId, { action: "getExportStatus" });
      if (!st || !st.ok) {
        stopPolling();
        showStatus((st && st.error) || "Failed to read export progress.", "error");
        exportBtn.disabled = false;
        exportBtn.textContent = "Export Chat as TXT";
        return;
      }

      if (st.phase === "loading_history") {
        showStatus("Loading full conversation history from top... (keep popup open)", "info");
        return;
      }

      if (st.phase === "collecting") {
        countEl.textContent = st.collectedCount + " collected";
        countEl.classList.remove("muted");
        showStatus(
          "Collecting full chat: " + st.percent + "% (" + st.collectedCount + " messages)...",
          "info"
        );
        return;
      }

      if (st.phase === "done" && st.result) {
        stopPolling();
        await finishDownload(st.result);
        exportBtn.disabled = false;
        exportBtn.textContent = "Export Chat as TXT";
        return;
      }

      if (st.phase === "error") {
        stopPolling();
        showStatus(st.error || "Failed to export conversation.", "error");
        exportBtn.disabled = false;
        exportBtn.textContent = "Export Chat as TXT";
      }
    } catch (err) {
      stopPolling();
      showStatus(
        err && err.message ? err.message : "Lost connection to tab while exporting.",
        "error"
      );
      exportBtn.disabled = false;
      exportBtn.textContent = "Export Chat as TXT";
    }
  }

  async function initPopup() {
    clearStatus();
    showWarning("");

    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs && tabs[0];

      if (!tab || !isSupportedUrl(tab.url)) {
        titleEl.textContent = "Not a ChatGPT conversation";
        titleEl.title = "";
        countEl.textContent = "—";
        exportBtn.disabled = true;
        showStatus(
          "Open a ChatGPT conversation (/c/ or /share/) on chatgpt.com to export.",
          "error"
        );
        return;
      }

      activeTabId = tab.id;
      const info = await sendTabMessage(activeTabId, { action: "inspect" });

      if (!info || !info.ok) {
        titleEl.textContent = (tab.title || "ChatGPT").replace(/\s*[|\-–]\s*ChatGPT$/i, "");
        countEl.textContent = "—";
        exportBtn.disabled = true;
        showStatus(
          (info && info.error) || "Could not read this ChatGPT conversation.",
          "error"
        );
        return;
      }

      titleEl.textContent = info.title;
      titleEl.title = info.title;
      countEl.textContent = info.loadedCount + " visible now";
      countEl.classList.remove("muted");
      exportBtn.disabled = false;
    } catch (err) {
      titleEl.textContent = "Unavailable";
      countEl.textContent = "—";
      exportBtn.disabled = true;
      showStatus(
        err && err.message ? err.message : "Failed to inspect the active tab.",
        "error"
      );
    }
  }

  exportBtn.addEventListener("click", async () => {
    if (!activeTabId) return;

    stopPolling();
    clearStatus();
    showWarning("");
    exportBtn.disabled = true;
    exportBtn.textContent = "Exporting Full Chat...";
    showStatus("Scanning full conversation... (keep popup open)", "info");

    try {
      const started = await sendTabMessage(activeTabId, { action: "startExport" });
      if (!started || !started.ok) {
        showStatus((started && started.error) || "Could not start export.", "error");
        exportBtn.disabled = false;
        exportBtn.textContent = "Export Chat as TXT";
        return;
      }

      await pollExportProgress();
      if (exportBtn.disabled) {
        pollTimer = setInterval(pollExportProgress, 300);
      }
    } catch (err) {
      stopPolling();
      showStatus(
        err && err.message ? err.message : "Unexpected error during export.",
        "error"
      );
      exportBtn.disabled = false;
      exportBtn.textContent = "Export Chat as TXT";
    }
  });

  document.addEventListener("DOMContentLoaded", initPopup);
})();
