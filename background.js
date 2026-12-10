chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (!request || !request.action) return;

  if (request.action === "downloadDataUrl") {
    chrome.downloads.download(
      {
        url: request.url,
        filename: request.filename || "ChatGPT_Conversation.txt",
        saveAs: false
      },
      (downloadId) => {
        if (chrome.runtime.lastError || !downloadId) {
          sendResponse({
            ok: false,
            error:
              (chrome.runtime.lastError && chrome.runtime.lastError.message) ||
              "Download failed."
          });
          return;
        }
        sendResponse({ ok: true, downloadId });
      }
    );
    return true;
  }

  if (request.action === "openPrintView") {
    const tabId = sender && sender.tab && sender.tab.id;
    const url = chrome.runtime.getURL(
      "print.html" + (tabId ? "?sourceTabId=" + encodeURIComponent(String(tabId)) : "")
    );
    chrome.tabs.create({ url }, (createdTab) => {
      if (chrome.runtime.lastError) {
        sendResponse({
          ok: false,
          error: chrome.runtime.lastError.message || "Could not open print tab."
        });
        return;
      }
      sendResponse({ ok: true, tabId: createdTab && createdTab.id });
    });
    return true;
  }
});
