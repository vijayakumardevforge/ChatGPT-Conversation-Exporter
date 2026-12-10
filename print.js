(() => {
  const PRINT_STORAGE_KEY = "chatgptExporterPrintPayload";
  const pageEl = document.getElementById("page");
  const infoEl = document.getElementById("toolbar-info");
  const printBtn = document.getElementById("print-btn");

  function sanitizeDocTitle(rawTitle) {
    const cleaned = (rawTitle || "")
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    return cleaned || "ChatGPT_Conversation";
  }

  function isTableDivider(line) {
    return /^\s*\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
  }

  function splitTableRow(line) {
    let trimmed = line.trim();
    if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
    if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
    return trimmed.split("|").map((cell) => cell.trim());
  }

  function renderTextContent(container, rawText) {
    const lines = String(rawText || "").split("\n");
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      if (!line.trim()) {
        i += 1;
        continue;
      }

      const fenceMatch = line.match(/^```([^\n]*)$/);
      if (fenceMatch) {
        const lang = (fenceMatch[1] || "").trim();
        const codeLines = [];
        i += 1;
        while (i < lines.length && !/^```\s*$/.test(lines[i])) {
          codeLines.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) i += 1;

        const wrap = document.createElement("div");
        wrap.className = "code-wrap";
        if (lang) {
          const langBar = document.createElement("div");
          langBar.className = "code-lang";
          langBar.textContent = lang;
          wrap.appendChild(langBar);
        }
        const pre = document.createElement("pre");
        const code = document.createElement("code");
        code.textContent = codeLines.join("\n");
        pre.appendChild(code);
        wrap.appendChild(pre);
        container.appendChild(wrap);
        continue;
      }

      const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
      if (headingMatch) {
        const level = Math.min(headingMatch[1].length, 4);
        const h = document.createElement("h" + level);
        h.textContent = headingMatch[2];
        container.appendChild(h);
        i += 1;
        continue;
      }

      if (line.includes("|") && i + 1 < lines.length && isTableDivider(lines[i + 1])) {
        const headers = splitTableRow(line);
        const table = document.createElement("table");
        const thead = document.createElement("thead");
        const trHead = document.createElement("tr");
        for (const cellText of headers) {
          const th = document.createElement("th");
          th.textContent = cellText;
          trHead.appendChild(th);
        }
        thead.appendChild(trHead);
        table.appendChild(thead);

        const tbody = document.createElement("tbody");
        i += 2;
        while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
          const cells = splitTableRow(lines[i]);
          const tr = document.createElement("tr");
          for (const cellText of cells) {
            const td = document.createElement("td");
            td.textContent = cellText;
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
          i += 1;
        }
        table.appendChild(tbody);
        container.appendChild(table);
        continue;
      }

      if (/^>\s?/.test(line)) {
        const quoteLines = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          quoteLines.push(lines[i].replace(/^>\s?/, ""));
          i += 1;
        }
        const bq = document.createElement("blockquote");
        bq.textContent = quoteLines.join("\n");
        container.appendChild(bq);
        continue;
      }

      if (/^\s*[-*]\s+/.test(line) || /^\s*\d+\.\s+/.test(line)) {
        const isOrdered = /^\s*\d+\.\s+/.test(line);
        const list = document.createElement(isOrdered ? "ol" : "ul");
        while (
          i < lines.length &&
          (isOrdered ? /^\s*\d+\.\s+/.test(lines[i]) : /^\s*[-*]\s+/.test(lines[i]))
        ) {
          const li = document.createElement("li");
          li.textContent = lines[i].replace(/^\s*(?:[-*]|\d+\.)\s+/, "");
          list.appendChild(li);
          i += 1;
        }
        container.appendChild(list);
        continue;
      }

      const paraLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^```/.test(lines[i]) &&
        !/^#{1,4}\s+/.test(lines[i]) &&
        !/^>\s?/.test(lines[i]) &&
        !/^\s*(?:[-*]|\d+\.)\s+/.test(lines[i])
      ) {
        if (lines[i].includes("|") && i + 1 < lines.length && isTableDivider(lines[i + 1])) {
          break;
        }
        paraLines.push(lines[i]);
        i += 1;
      }

      if (paraLines.length > 0) {
        const p = document.createElement("p");
        p.textContent = paraLines.join("\n");
        container.appendChild(p);
      }
    }
  }

  function renderDocument(payload) {
    document.title = sanitizeDocTitle(payload.title);

    const header = document.createElement("header");
    header.className = "doc-header";

    const h1 = document.createElement("h1");
    h1.className = "doc-title";
    h1.textContent = payload.title || "ChatGPT Conversation";
    header.appendChild(h1);

    const meta = document.createElement("p");
    meta.className = "doc-meta";
    meta.textContent =
      "Exported: " +
      (payload.exportedAt || new Date().toLocaleString()) +
      " • " +
      payload.totalCount +
      " messages (" +
      payload.userCount +
      " user, " +
      payload.assistantCount +
      " ChatGPT)";
    header.appendChild(meta);

    if (payload.partialLoaded && payload.partialNote) {
      const warn = document.createElement("div");
      warn.className = "doc-warning";
      warn.textContent = payload.partialNote;
      header.appendChild(warn);
    }

    pageEl.appendChild(header);

    const frag = document.createDocumentFragment();
    for (const msg of payload.messages || []) {
      const article = document.createElement("article");
      article.className = "message";

      const badge = document.createElement("span");
      badge.className =
        "role-badge " + (msg.role === "USER" ? "role-user" : "role-assistant");
      badge.textContent = msg.role || "MESSAGE";
      article.appendChild(badge);

      const body = document.createElement("div");
      body.className = "msg-body";
      renderTextContent(body, msg.content);
      article.appendChild(body);

      frag.appendChild(article);
    }

    pageEl.appendChild(frag);
    infoEl.textContent =
      payload.totalCount + ' messages ready • Choose "Save as PDF" in the print dialog';

    setTimeout(() => {
      window.print();
    }, 250);
  }

  printBtn.addEventListener("click", () => {
    window.print();
  });

  async function loadPayload() {
    const params = new URLSearchParams(window.location.search);
    const sourceTabIdRaw = params.get("sourceTabId");
    if (sourceTabIdRaw) {
      const sourceTabId = Number(sourceTabIdRaw);
      if (Number.isInteger(sourceTabId) && sourceTabId > 0) {
        const res = await chrome.tabs.sendMessage(sourceTabId, { action: "getExportStatus" });
        if (res && res.ok && res.result) {
          return res.result;
        }
      }
    }

    const raw = localStorage.getItem(PRINT_STORAGE_KEY);
    if (!raw) return null;
    const payload = JSON.parse(raw);
    localStorage.removeItem(PRINT_STORAGE_KEY);
    return payload;
  }

  (async () => {
    try {
      const payload = await loadPayload();
      if (!payload) {
        infoEl.textContent = "No export data found.";
        const empty = document.createElement("div");
        empty.className = "empty-state";
        empty.textContent =
          "No exported conversation payload was found. Open a ChatGPT tab, select PDF in the extension popup, and click Export PDF again.";
        pageEl.appendChild(empty);
        printBtn.disabled = true;
        return;
      }

      renderDocument(payload);
    } catch (err) {
      infoEl.textContent = "Failed to render printable conversation.";
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = err && err.message ? err.message : "Invalid print payload.";
      pageEl.appendChild(empty);
      printBtn.disabled = true;
    }
  })();
})();
