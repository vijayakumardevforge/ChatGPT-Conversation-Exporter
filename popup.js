(() => {
  const titleEl = document.getElementById("conv-title");
  const countEl = document.getElementById("msg-count");
  const formatSelect = document.getElementById("format-select");
  const exportBtn = document.getElementById("export-btn");
  const copyBtn = document.getElementById("copy-btn");
  const statusEl = document.getElementById("status-msg");
  const warningEl = document.getElementById("warning-msg");

  const EXPECTED_VERSION = 12;
  const PRINT_STORAGE_KEY = "chatgptExporterPrintPayload";

  const FORMAT_LABELS = {
    txt: "Export TXT",
    md: "Export MD",
    json: "Export JSON",
    pdf: "Export PDF"
  };

  const MIME_TYPES = {
    txt: "text/plain;charset=utf-8",
    md: "text/markdown;charset=utf-8",
    json: "application/json;charset=utf-8"
  };

  let activeTabId = null;
  let pollTimer = null;
  let pollInFlight = false;
  let isBusy = false;
  let pendingAction = "download";
  let cachedExportData = null;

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

  function setControlsBusy(busy, actionMode) {
    isBusy = busy;
    formatSelect.disabled = busy;
    exportBtn.disabled = busy;
    copyBtn.disabled = false;
    if (busy) {
      exportBtn.textContent = actionMode === "copy" ? "Collecting..." : "Exporting...";
      copyBtn.textContent = "Stop";
      copyBtn.title = "Stop scanning and export messages collected so far";
    } else {
      exportBtn.textContent = FORMAT_LABELS[formatSelect.value] || "Export TXT";
      copyBtn.textContent = "Copy";
      copyBtn.title = "Copy formatted conversation to clipboard";
    }
  }

  function updateActionLabels() {
    if (!isBusy) {
      exportBtn.textContent = FORMAT_LABELS[formatSelect.value] || "Export TXT";
    }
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

  function sanitizeFilename(rawTitle, ext) {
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
    return cleaned + "." + ext;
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

    if (data.partialLoaded && data.partialNote) {
      lines.push("Note: " + data.partialNote);
    }

    lines.push("", "----------------------------------------");

    for (const msg of data.messages) {
      lines.push("", msg.role + ":", msg.content, "", "----------------------------------------");
    }

    return lines.join("\n") + "\n";
  }

  function buildMarkdownContent(data) {
    const lines = [
      "# " + data.title,
      "",
      "- **Exported:** " + formatExportDate(new Date()),
      "- **Messages:** " +
        data.totalCount +
        " (" +
        data.userCount +
        " user, " +
        data.assistantCount +
        " ChatGPT)"
    ];

    if (data.sourceUrl) {
      lines.push("- **Source:** " + data.sourceUrl);
    }
    if (data.partialLoaded && data.partialNote) {
      lines.push("", "> **Note:** " + data.partialNote);
    }

    lines.push("", "---");

    for (const msg of data.messages) {
      const heading = msg.role === "USER" ? "## User" : "## ChatGPT";
      lines.push("", heading, "", msg.content, "", "---");
    }

    return lines.join("\n") + "\n";
  }

  function buildJsonContent(data) {
    const payload = {
      title: data.title,
      exportedAt: new Date().toISOString(),
      sourceUrl: data.sourceUrl || null,
      totalCount: data.totalCount,
      userCount: data.userCount,
      assistantCount: data.assistantCount,
      partialLoaded: Boolean(data.partialLoaded),
      partialNote: data.partialNote || "",
      messages: data.messages
    };
    return JSON.stringify(payload, null, 2) + "\n";
  }

  function formatForExport(data, format) {
    if (format === "md") return buildMarkdownContent(data);
    if (format === "json") return buildJsonContent(data);
    return buildTxtContent(data);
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

  function downloadFile(filename, content, mimeType) {
    return new Promise((resolve, reject) => {
      const blob = new Blob([content], { type: mimeType || "text/plain;charset=utf-8" });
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

  async function openPdfView(data) {
    const payload = {
      title: data.title,
      exportedAt: formatExportDate(new Date()),
      totalCount: data.totalCount,
      userCount: data.userCount,
      assistantCount: data.assistantCount,
      partialLoaded: Boolean(data.partialLoaded),
      partialNote: data.partialNote || "",
      messages: data.messages
    };

    try {
      localStorage.setItem(PRINT_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      throw new Error(
        "Conversation is too large for PDF print buffer. Please export as .md, .txt, or .json."
      );
    }

    await chrome.tabs.create({ url: chrome.runtime.getURL("print.html") });
  }

  function updateSummaryUI(data) {
    titleEl.textContent = data.title;
    titleEl.title = data.title;
    countEl.textContent =
      data.totalCount + " (" + data.userCount + " user, " + data.assistantCount + " ChatGPT)";
    countEl.classList.remove("muted");
    if (data.partialLoaded) {
      showWarning(data.partialNote);
    }
  }

  async function notifyDelivered(message) {
    if (!activeTabId) return;
    try {
      await sendTabMessage(activeTabId, { action: "markDelivered", message });
    } catch {
      // Ignore if tab closed.
    }
  }

  async function completeAction(data) {
    if (!data.cancelled) {
      cachedExportData = data;
    }
    updateSummaryUI(data);

    const selectedFormat = formatSelect.value;

    if (pendingAction === "copy") {
      const copyFormat = selectedFormat === "pdf" ? "md" : selectedFormat;
      const content = formatForExport(data, copyFormat);
      await navigator.clipboard.writeText(content);
      const label = copyFormat.toUpperCase();
      const statusText =
        "Copied " +
        data.totalCount +
        " messages as " +
        label +
        (selectedFormat === "pdf" ? " (Markdown for paste)" : "") +
        "!";
      showStatus(statusText, "success");
      await notifyDelivered(statusText);
      return;
    }

    if (selectedFormat === "pdf") {
      await openPdfView(data);
      const statusText = "Opened printable PDF view for " + data.totalCount + " messages.";
      showStatus(statusText, "success");
      await notifyDelivered(statusText);
      return;
    }

    const filename = sanitizeFilename(data.title, selectedFormat);
    const content = formatForExport(data, selectedFormat);
    await downloadFile(filename, content, MIME_TYPES[selectedFormat]);

    const statusText =
      (data.partialLoaded ? "Exported " : "Exported full chat (") +
      data.totalCount +
      (data.partialLoaded ? " messages" : " messages)") +
      ' to "' +
      filename +
      '".';
    showStatus(statusText, "success");
    await notifyDelivered(statusText);
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  async function pollExportProgress() {
    if (!activeTabId || pollInFlight) return;
    pollInFlight = true;
    try {
      const st = await sendTabMessage(activeTabId, { action: "getExportStatus" });
      if (!st || !st.ok) {
        stopPolling();
        showStatus((st && st.error) || "Failed to read export progress.", "error");
        setControlsBusy(false, pendingAction);
        return;
      }

      const secs = Math.max(0, Math.round((st.elapsedMs || 0) / 1000));

      if (st.phase === "starting") {
        showStatus("Starting scan... (" + secs + "s)", "info");
        return;
      }

      if (st.phase === "loading_history") {
        if (st.collectedCount > 0) {
          countEl.textContent = st.collectedCount + " loaded";
          countEl.classList.remove("muted");
        }
        showStatus(
          "Loading history (step " +
            (st.historyStep || 1) +
            ", " +
            (st.collectedCount || 0) +
            " msgs, " +
            secs +
            "s)...",
          "info"
        );
        return;
      }

      if (st.phase === "collecting") {
        countEl.textContent = st.collectedCount + " collected";
        countEl.classList.remove("muted");
        showStatus(
          "Collecting chat: " +
            st.percent +
            "% (" +
            st.collectedCount +
            " msgs, " +
            secs +
            "s)...",
          "info"
        );
        return;
      }

      if (st.phase === "done" && st.result) {
        stopPolling();
        await completeAction(st.result);
        setControlsBusy(false, pendingAction);
        return;
      }

      if (st.phase === "error") {
        stopPolling();
        showStatus(st.error || "Failed to export conversation.", "error");
        setControlsBusy(false, pendingAction);
      }
    } catch (err) {
      stopPolling();
      showStatus(
        err && err.message ? err.message : "Lost connection to tab while exporting.",
        "error"
      );
      setControlsBusy(false, pendingAction);
    } finally {
      pollInFlight = false;
    }
  }

  async function startAction(mode) {
    if (!activeTabId || isBusy) return;

    pendingAction = mode;
    stopPolling();
    clearStatus();
    showWarning("");

    if (cachedExportData) {
      setControlsBusy(true, mode);
      try {
        await completeAction(cachedExportData);
      } catch (err) {
        showStatus(
          err && err.message ? err.message : "Failed to complete action.",
          "error"
        );
      } finally {
        setControlsBusy(false, mode);
      }
      return;
    }

    setControlsBusy(true, mode);
    showStatus("Scanning full conversation... (you can keep or reopen popup)", "info");

    try {
      const started = await sendTabMessage(activeTabId, {
        action: "startExport",
        mode,
        format: formatSelect.value,
        source: "toolbar"
      });
      if (!started || !started.ok) {
        showStatus((started && started.error) || "Could not start export.", "error");
        setControlsBusy(false, mode);
        return;
      }

      await pollExportProgress();
      if (isBusy) {
        pollTimer = setInterval(pollExportProgress, 250);
      }
    } catch (err) {
      stopPolling();
      showStatus(
        err && err.message ? err.message : "Unexpected error during export.",
        "error"
      );
      setControlsBusy(false, mode);
    }
  }

  async function initPopup() {
    clearStatus();
    showWarning("");
    updateActionLabels();

    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs && tabs[0];

      if (!tab || !isSupportedUrl(tab.url)) {
        titleEl.textContent = "Not a ChatGPT conversation";
        titleEl.title = "";
        countEl.textContent = "—";
        exportBtn.disabled = true;
        copyBtn.disabled = true;
        formatSelect.disabled = true;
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
        copyBtn.disabled = true;
        formatSelect.disabled = true;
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
      copyBtn.disabled = false;
      formatSelect.disabled = false;

      // Resume live progress or show result if an export was already started before popup reopened.
      const st = await sendTabMessage(activeTabId, { action: "getExportStatus" });
      if (st && st.ok) {
        if (st.activeJob && st.activeJob.format && FORMAT_LABELS[st.activeJob.format]) {
          formatSelect.value = st.activeJob.format;
          updateActionLabels();
        }
        if (st.running) {
          pendingAction = (st.activeJob && st.activeJob.mode) || "download";
          setControlsBusy(true, pendingAction);
          await pollExportProgress();
          if (isBusy && !pollTimer) {
            pollTimer = setInterval(pollExportProgress, 250);
          }
        } else if (st.phase === "done" && st.result) {
          if (!st.result.cancelled) {
            cachedExportData = st.result;
          }
          updateSummaryUI(st.result);
          if (st.delivered) {
            showStatus(
              st.deliveryMessage ||
                "Completed: " + st.result.totalCount + " messages ready.",
              "success"
            );
          } else {
            pendingAction = (st.activeJob && st.activeJob.mode) || "download";
            try {
              await completeAction(st.result);
            } catch {
              showStatus(
                "Ready (" +
                  st.result.totalCount +
                  " messages). Click " +
                  (pendingAction === "copy" ? "Copy" : "Export") +
                  " to finish.",
                "success"
              );
            }
          }
        } else if (st.phase === "error" && st.error) {
          showStatus(st.error, "error");
        }
      }
    } catch (err) {
      titleEl.textContent = "Unavailable";
      countEl.textContent = "—";
      exportBtn.disabled = true;
      copyBtn.disabled = true;
      formatSelect.disabled = true;
      showStatus(
        err && err.message ? err.message : "Failed to inspect the active tab.",
        "error"
      );
    }
  }

  formatSelect.addEventListener("change", updateActionLabels);
  exportBtn.addEventListener("click", () => startAction("download"));
  copyBtn.addEventListener("click", async () => {
    if (isBusy) {
      if (!activeTabId) return;
      copyBtn.disabled = true;
      copyBtn.textContent = "Stopping...";
      try {
        await sendTabMessage(activeTabId, { action: "stopExport" });
      } catch {
        // Ignore stop errors; polling will surface connection loss if any.
      }
      return;
    }
    startAction("copy");
  });

  document.addEventListener("DOMContentLoaded", initPopup);
})();
