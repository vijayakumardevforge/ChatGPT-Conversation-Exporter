(() => {
  if (window.__chatgptExporterCleanup) {
    try {
      window.__chatgptExporterCleanup();
    } catch {
      // Ignore cleanup errors from prior injection.
    }
  }
  if (window.__chatgptExporterListener) {
    try {
      chrome.runtime.onMessage.removeListener(window.__chatgptExporterListener);
    } catch {
      // Ignore invalidated context from a previous extension reload.
    }
  }

  const EXTRACTOR_VERSION = 12;
  const CONVERSATION_PATH_RE = /^\/(c|share)\/[^/]+/;

  const exportState = {
    running: false,
    cancelRequested: false,
    phase: "idle",
    percent: 0,
    collectedCount: 0,
    historyStep: 0,
    startedAt: 0,
    sourceUrl: "",
    activeJob: null,
    delivered: false,
    deliveryMessage: "",
    deliveryError: "",
    result: null,
    error: ""
  };

  let lastKnownUrl = window.location.href;
  let lastCachedTabContent = null;
  const uiListeners = new Set();

  function notifyUiUpdate() {
    for (const fn of uiListeners) {
      try {
        fn();
      } catch {
        // Ignore UI update listener errors.
      }
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function nextFrame(timeoutMs = 35) {
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      const timer = setTimeout(done, timeoutMs);
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          clearTimeout(timer);
          done();
        });
      }
    });
  }

  function isConversationPage() {
    return (
      window.location.hostname === "chatgpt.com" &&
      CONVERSATION_PATH_RE.test(window.location.pathname)
    );
  }

  function getConversationTitle() {
    let title = (document.title || "").trim();
    title = title.replace(/\s*[|\-–]\s*ChatGPT$/i, "").trim();
    if (!title || /^chatgpt$/i.test(title)) {
      const activeNav = document.querySelector('nav a[aria-current="page"]');
      if (activeNav && activeNav.textContent) {
        title = activeNav.textContent.trim();
      }
    }
    return title || "ChatGPT Conversation";
  }

  function isUiChromeElement(el) {
    if (!(el instanceof Element)) return false;
    const tag = el.tagName.toLowerCase();
    if (
      tag === "button" ||
      tag === "svg" ||
      tag === "style" ||
      tag === "script" ||
      tag === "nav" ||
      tag === "aside" ||
      tag === "form"
    ) {
      return true;
    }
    if (el.classList.contains("sr-only")) {
      return true;
    }
    const role = el.getAttribute("role");
    if (
      role === "status" ||
      role === "toolbar" ||
      role === "navigation" ||
      role === "complementary"
    ) {
      return true;
    }
    const testId = el.getAttribute("data-testid") || "";
    if (testId.includes("action") || testId.includes("copy-turn")) {
      return true;
    }
    return false;
  }

  function extractCodeBlock(preEl) {
    const cmLines = preEl.querySelectorAll(".cm-line");
    const codeEl = preEl.querySelector("code, .cm-content");
    let lang = "";

    const headerCandidates = preEl.querySelectorAll(
      ":scope > div:first-child span, :scope > div:first-child div"
    );
    for (const node of headerCandidates) {
      if (node.closest("button") || node.querySelector("button")) continue;
      const txt = (node.textContent || "").trim();
      if (txt && txt.length <= 24 && !/\s{2,}/.test(txt) && !/^copy code$/i.test(txt)) {
        lang = txt.toLowerCase();
        break;
      }
    }

    let raw = "";
    if (cmLines.length > 0) {
      raw = Array.from(cmLines)
        .map((line) => (line.textContent || "").replace(/\u00a0/g, " "))
        .join("\n")
        .replace(/\n+$/, "");
    } else if (codeEl) {
      raw = (codeEl.innerText || codeEl.textContent || "")
        .replace(/\r\n/g, "\n")
        .replace(/\n+$/, "");
    }

    if (!raw.trim()) {
      return { text: "[Code block not currently rendered in DOM]", unrendered: true };
    }

    return { text: "```" + lang + "\n" + raw + "\n```", unrendered: false };
  }

  function extractTable(tableEl) {
    const rows = Array.from(tableEl.querySelectorAll("tr"));
    if (!rows.length) return "";

    const lines = [];
    rows.forEach((tr, idx) => {
      const cells = Array.from(tr.querySelectorAll("th, td"));
      if (!cells.length) return;
      const values = cells.map((cell) =>
        (cell.innerText || cell.textContent || "")
          .replace(/\s*\n+\s*/g, " / ")
          .replace(/\|/g, "\\|")
          .trim()
      );
      lines.push("| " + values.join(" | ") + " |");
      if (idx === 0) {
        lines.push("| " + values.map(() => "---").join(" | ") + " |");
      }
    });
    return lines.join("\n");
  }

  function extractInline(node) {
    if (node.nodeType === Node.TEXT_NODE) {
      return node.nodeValue || "";
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      return "";
    }
    const el = node;
    if (isUiChromeElement(el)) {
      return "";
    }
    const tag = el.tagName.toLowerCase();
    if (tag === "br") {
      return "\n";
    }
    if (tag === "img") {
      const alt = (el.getAttribute("alt") || "Image").trim();
      return "[" + alt + "]";
    }
    if (tag === "code" && !el.closest("pre")) {
      return "`" + (el.textContent || "") + "`";
    }
    if (tag === "a") {
      const text = (el.textContent || "").trim();
      const href = el.getAttribute("href") || "";
      if (href && /^https?:/i.test(href) && href !== text) {
        return text ? text + " (" + href + ")" : href;
      }
      return text;
    }

    let out = "";
    for (const child of el.childNodes) {
      out += extractInline(child);
    }
    return out;
  }

  function extractList(listEl, depth, stats) {
    const isOrdered = listEl.tagName.toLowerCase() === "ol";
    const start = parseInt(listEl.getAttribute("start") || "1", 10) || 1;
    const indent = "  ".repeat(depth);
    const items = Array.from(listEl.children).filter(
      (c) => c.tagName && c.tagName.toLowerCase() === "li"
    );

    const lines = [];
    items.forEach((li, idx) => {
      const prefix = isOrdered ? start + idx + ". " : "- ";
      const itemParts = [];
      const nestedLists = [];

      for (const child of li.childNodes) {
        if (child.nodeType === Node.ELEMENT_NODE) {
          const cTag = child.tagName.toLowerCase();
          if (cTag === "ul" || cTag === "ol") {
            nestedLists.push(child);
            continue;
          }
          const block = extractBlock(child, depth, stats).trim();
          if (block) itemParts.push(block);
        } else if (child.nodeType === Node.TEXT_NODE) {
          const t = (child.nodeValue || "").trim();
          if (t) itemParts.push(t);
        }
      }

      lines.push(indent + prefix + itemParts.join("\n" + indent + "  "));
      for (const nested of nestedLists) {
        const sub = extractList(nested, depth + 1, stats);
        if (sub) lines.push(sub);
      }
    });
    return lines.join("\n");
  }

  function extractBlock(node, listDepth, stats) {
    if (node.nodeType === Node.TEXT_NODE) {
      return (node.nodeValue || "").trim();
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      return "";
    }
    const el = node;
    if (isUiChromeElement(el)) {
      return "";
    }

    const tag = el.tagName.toLowerCase();

    if (tag === "pre") {
      const res = extractCodeBlock(el);
      if (res.unrendered) stats.unrenderedCodeBlocks += 1;
      return res.text;
    }
    if (tag === "table") {
      return extractTable(el);
    }
    if (tag === "ul" || tag === "ol") {
      return extractList(el, listDepth, stats);
    }
    if (/^h[1-6]$/.test(tag)) {
      const level = parseInt(tag.slice(1), 10);
      const txt = extractInline(el).replace(/\s+/g, " ").trim();
      return txt ? "#".repeat(level) + " " + txt : "";
    }
    if (tag === "blockquote") {
      const inner = extractChildrenBlocks(el, listDepth, stats);
      if (!inner) return "";
      return inner
        .split("\n")
        .map((line) => (line ? "> " + line : ">"))
        .join("\n");
    }
    if (tag === "p") {
      return extractInline(el).trim();
    }
    if (tag === "hr") {
      return "---";
    }
    if (tag === "textarea") {
      return (el.value || el.textContent || "").trim();
    }
    if (tag === "img") {
      const alt = (el.getAttribute("alt") || "Image").trim();
      return "[" + alt + "]";
    }

    const hasBlockChildren = Array.from(el.children).some((c) =>
      /^(p|div|section|article|pre|ul|ol|table|blockquote|h[1-6]|hr)$/i.test(c.tagName)
    );
    if (!hasBlockChildren) {
      return extractInline(el).trim();
    }

    return extractChildrenBlocks(el, listDepth, stats);
  }

  function extractChildrenBlocks(container, listDepth, stats) {
    const parts = [];
    for (const child of container.childNodes) {
      const rendered = extractBlock(child, listDepth, stats).trim();
      if (rendered) {
        parts.push(rendered);
      }
    }
    return parts.join("\n\n");
  }

  function getTurnHeadingRole(headingEl) {
    const raw = (headingEl.textContent || headingEl.getAttribute("aria-label") || "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
    if (/^you\s+said:?$/.test(raw)) return "USER";
    if (/^(chatgpt|assistant)(\s*\([^)]*\))?\s+said:?$/.test(raw)) return "CHATGPT";
    return "";
  }

  function findTurnHeadings(root) {
    const candidates = root.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]');
    const result = [];
    for (const el of candidates) {
      if (el.closest("nav, aside, form")) continue;
      const role = getTurnHeadingRole(el);
      if (role) {
        result.push({ el, role });
      }
    }
    return result;
  }

  function findMarkdownAndBubbleNodes(root) {
    const nodes = root.querySelectorAll(
      '[data-message-id], .markdown, [class*="markdown-"], .prose, [class*="prose"], .whitespace-pre-wrap'
    );
    const out = [];
    for (const el of nodes) {
      if (el.closest("nav, aside, form, pre, code")) continue;
      if (out.some((prev) => prev.el.contains(el) || el.contains(prev.el))) continue;

      let role = "";
      const roleAttr = (el.getAttribute("data-message-author-role") || "").toLowerCase();
      if (roleAttr === "user") role = "USER";
      else if (roleAttr === "assistant" || roleAttr === "model") role = "CHATGPT";
      else if (el.classList.contains("whitespace-pre-wrap")) role = "USER";
      else if (
        el.classList.contains("markdown") ||
        el.classList.contains("prose") ||
        /markdown|prose/i.test(el.className || "")
      ) {
        role = "CHATGPT";
      }

      if (role) {
        out.push({ el, role });
      }
    }
    return out;
  }

  function countPotentialMessages(root) {
    if (!root) return 0;
    const roleCount = root.querySelectorAll("[data-message-author-role]").length;
    if (roleCount > 0) return roleCount;
    const turnCount = root.querySelectorAll('[data-testid^="conversation-turn-"], article').length;
    if (turnCount > 0) return turnCount;
    const headingCount = findTurnHeadings(root).length;
    if (headingCount > 0) return headingCount;
    return findMarkdownAndBubbleNodes(root).length;
  }

  function findConversationRoot() {
    const candidates = [
      ...document.querySelectorAll(
        '[role="region"][aria-label*="Conversation" i], section[aria-label*="Conversation" i], [aria-label="Conversation"]'
      ),
      ...document.querySelectorAll("main"),
      document.body
    ];

    for (const el of candidates) {
      if (el && countPotentialMessages(el) > 0) {
        return el;
      }
    }
    return document.querySelector("main") || document.body;
  }

  function getMessageStableId(el) {
    const msgNode =
      el.closest("[data-message-id]") ||
      (el.hasAttribute("data-message-id") ? el : el.querySelector("[data-message-id]"));
    if (msgNode) {
      const id = msgNode.getAttribute("data-message-id");
      if (id) return "msg:" + id;
    }
    const turnNode = el.closest("[data-turn-id]");
    if (turnNode) {
      const tid = turnNode.getAttribute("data-turn-id");
      if (tid) return "turn:" + tid;
    }
    return "";
  }

  function buildMessageRecord(el, role, content, localStats, prevSnippet) {
    const rect = el.getBoundingClientRect();
    const stableId = getMessageStableId(el);
    let key = "";
    if (stableId) {
      key = role + "::" + stableId;
    } else {
      const norm = content.replace(/\s+/g, " ").trim();
      const head = norm.slice(0, 140);
      if (norm.length <= 25 && prevSnippet) {
        key = role + "::" + head + "::after:" + prevSnippet.slice(0, 50);
      } else {
        key = role + "::" + head;
      }
    }

    return {
      key,
      role,
      content,
      top: rect.top,
      unrenderedCount: localStats.unrenderedCodeBlocks,
      _el: el
    };
  }

  function detectTurnElementRole(turn) {
    const turnType = (turn.getAttribute("data-turn") || "").toLowerCase();
    if (turnType === "user") return "USER";
    if (turnType === "assistant" || turnType === "model" || turnType === "chatgpt") return "CHATGPT";

    const roleChild = turn.querySelector("[data-message-author-role]");
    if (roleChild) {
      const r = (roleChild.getAttribute("data-message-author-role") || "").toLowerCase();
      if (r === "user") return "USER";
      if (r === "assistant" || r === "model") return "CHATGPT";
    }

    for (const h of turn.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]')) {
      const r = getTurnHeadingRole(h);
      if (r) return r;
    }

    if (turn.querySelector('.markdown, [class*="markdown-"], [data-testid="good-response-turn-action-button"]')) {
      return "CHATGPT";
    }
    if (
      turn.querySelector('button[aria-label*="Good response" i], button[aria-label*="Read aloud" i], button[aria-label="Feedback"]')
    ) {
      return "CHATGPT";
    }
    if (turn.querySelector('button[aria-label="Edit message"], .whitespace-pre-wrap')) {
      return "USER";
    }
    return "";
  }

  function extractSnapshotMessages(root) {
    // Strategy 1: data-message-author-role
    function tryStrategy1() {
      const out = [];
      let prev = "";
      const roleNodes = root.querySelectorAll("[data-message-author-role]");
      for (const msgEl of roleNodes) {
        if (msgEl.closest("nav, aside, form")) continue;
        const rawRole = (msgEl.getAttribute("data-message-author-role") || "").toLowerCase();
        if (rawRole !== "user" && rawRole !== "assistant" && rawRole !== "model") continue;

        const label = rawRole === "user" ? "USER" : "CHATGPT";
        const localStats = { unrenderedCodeBlocks: 0 };
        let text = extractChildrenBlocks(msgEl, 0, localStats).trim();

        const turnEl = msgEl.closest('article, [data-testid^="conversation-turn-"]');
        if (rawRole === "user" && turnEl) {
          const attachImgs = turnEl.querySelectorAll('img[alt="User attachment"]');
          if (attachImgs.length > 0 && !text.includes("[User attachment]")) {
            const attachments = Array.from(attachImgs).map((img) => {
              const src = img.getAttribute("src") || "";
              return src ? "[User attachment: " + src + "]" : "[User attachment]";
            });
            text = text ? attachments.join("\n") + "\n\n" + text : attachments.join("\n");
          }
        }

        if (text) {
          out.push(buildMessageRecord(msgEl, label, text, localStats, prev));
          prev = text.replace(/\s+/g, " ").trim();
        }
      }
      return out;
    }

    // Strategy 2: conversation-turn / article wrappers (splitting if one wrapper holds both roles)
    function tryStrategy2() {
      const out = [];
      let prev = "";
      const turns = root.querySelectorAll('[data-testid^="conversation-turn-"], article');
      for (const turn of turns) {
        if (turn.closest("nav, aside, form")) continue;

        const headingsInTurn = findTurnHeadings(turn);
        const hasBothHeadings =
          headingsInTurn.some((h) => h.role === "USER") &&
          headingsInTurn.some((h) => h.role === "CHATGPT");

        if (hasBothHeadings) {
          const splitRecs = tryStrategy3(turn);
          for (const r of splitRecs) {
            out.push(r);
            prev = r.content.replace(/\s+/g, " ").trim();
          }
          continue;
        }

        const label = detectTurnElementRole(turn);
        if (!label) continue;

        const localStats = { unrenderedCodeBlocks: 0 };
        const text = extractChildrenBlocks(turn, 0, localStats).trim();
        if (text) {
          out.push(buildMessageRecord(turn, label, text, localStats, prev));
          prev = text.replace(/\s+/g, " ").trim();
        }
      }
      return out;
    }

    // Strategy 3: heading-anchored ("You said:" / "ChatGPT said:")
    function tryStrategy3(scopeRoot) {
      const out = [];
      let prev = "";
      const headings = findTurnHeadings(scopeRoot);
      if (!headings.length) return out;

      const headingSet = new Set(headings.map((h) => h.el));
      const containsAnotherHeading = (el) => {
        if (headingSet.has(el)) return true;
        for (const h of headings) {
          if (el.contains(h.el)) return true;
        }
        return false;
      };

      for (const { el: headingEl, role } of headings) {
        const localStats = { unrenderedCodeBlocks: 0 };
        let contentParts = [];
        let anchorEl = headingEl;
        let cur = headingEl;

        for (let depth = 0; depth < 6 && cur && cur.parentElement; depth++) {
          const parent = cur.parentElement;
          if (parent === scopeRoot || parent.tagName.toLowerCase() === "body") break;

          const parts = [];
          let foundSelf = false;
          for (const sib of parent.children) {
            if (sib === cur) {
              foundSelf = true;
              continue;
            }
            if (!foundSelf) continue;
            if (containsAnotherHeading(sib)) break;

            const txt = extractBlock(sib, 0, localStats).trim();
            if (txt) {
              parts.push(txt);
              if (anchorEl === headingEl) anchorEl = sib;
            }
          }

          if (parts.length > 0) {
            contentParts = parts;
            break;
          }
          cur = parent;
        }

        if (role === "USER") {
          const wrapper = headingEl.parentElement;
          if (wrapper) {
            const imgs = wrapper.querySelectorAll('img[alt="User attachment"]');
            const joined = contentParts.join("\n\n");
            if (imgs.length > 0 && !joined.includes("[User attachment]")) {
              const attachLines = Array.from(imgs).map((img) => {
                const src = img.getAttribute("src") || "";
                return src ? "[User attachment: " + src + "]" : "[User attachment]";
              });
              contentParts = attachLines.concat(contentParts);
            }
          }
        }

        const content = contentParts.join("\n\n").trim();
        if (content) {
          out.push(buildMessageRecord(anchorEl, role, content, localStats, prev));
          prev = content.replace(/\s+/g, " ").trim();
        }
      }
      return out;
    }

    // Strategy 4: markdown / user-bubble class fallback
    function tryStrategy4() {
      const out = [];
      let prev = "";
      const mdNodes = findMarkdownAndBubbleNodes(root);
      for (const { el, role } of mdNodes) {
        const localStats = { unrenderedCodeBlocks: 0 };
        const text = extractChildrenBlocks(el, 0, localStats).trim();
        if (text) {
          out.push(buildMessageRecord(el, role, text, localStats, prev));
          prev = text.replace(/\s+/g, " ").trim();
        }
      }
      return out;
    }

    // Strategy 5: if a strategy found USER records without CHATGPT, locate each user turn's
    // sibling assistant turn/block in the conversation list.
    function tryStrategy5(userSeedList) {
      if (!userSeedList.length) return [];
      // Find lowest common ancestor of the first 2 user elements (or walk up from first user el to find repeating turn list).
      const userAnchors = [];
      for (const rec of userSeedList) {
        // Re-locate DOM element by matching or attach el on buildMessageRecord? Better: store _el temporarily!
        if (rec._el) userAnchors.push(rec);
      }
      if (!userAnchors.length) return [];

      // Find the list container whose direct children contain separate user turns.
      let listContainer = null;
      let cur = userAnchors[0]._el;
      while (cur && cur !== root && cur !== document.body) {
        const parent = cur.parentElement;
        if (!parent) break;
        if (userAnchors.length >= 2) {
          const childrenWithUsers = Array.from(parent.children).filter((ch) =>
            userAnchors.some((u) => ch.contains(u._el))
          );
          if (childrenWithUsers.length >= 2) {
            listContainer = parent;
            break;
          }
        }
        cur = parent;
      }

      if (!listContainer) return [];

      const out = [];
      let prev = "";
      for (const turnEl of listContainer.children) {
        if (turnEl.closest("nav, aside, form") || isUiChromeElement(turnEl)) continue;
        const matchedUsers = userAnchors.filter((u) => turnEl.contains(u._el));
        if (matchedUsers.length > 0) {
          for (const u of matchedUsers) {
            out.push(u);
            prev = u.content.replace(/\s+/g, " ").trim();
          }
          // Check if assistant content is ALSO inside this same turnEl (after the user wrapper)!
          const uRoot = matchedUsers[matchedUsers.length - 1]._el;
          let probe = uRoot;
          while (probe && probe.parentElement && probe.parentElement !== turnEl) {
            probe = probe.parentElement;
          }
          if (probe && probe.parentElement === turnEl) {
            const afterParts = [];
            const localStats = { unrenderedCodeBlocks: 0 };
            let afterSelf = false;
            for (const sib of turnEl.children) {
              if (sib === probe) { afterSelf = true; continue; }
              if (!afterSelf) continue;
              const txt = extractBlock(sib, 0, localStats).trim();
              if (txt) afterParts.push(txt);
            }
            const afterTxt = afterParts.join("\n\n").trim();
            if (afterTxt) {
              out.push(buildMessageRecord(turnEl, "CHATGPT", afterTxt, localStats, prev));
              prev = afterTxt.replace(/\s+/g, " ").trim();
            }
          }
        } else {
          // Sibling turn container without a matched user node -> treat as CHATGPT turn if it has text!
          const localStats = { unrenderedCodeBlocks: 0 };
          const txt = extractChildrenBlocks(turnEl, 0, localStats).trim();
          if (txt && !/^you've reached the maximum length/i.test(txt)) {
            out.push(buildMessageRecord(turnEl, "CHATGPT", txt, localStats, prev));
            prev = txt.replace(/\s+/g, " ").trim();
          }
        }
      }
      return out;
    }

    const s1 = tryStrategy1();
    const s2 = tryStrategy2();
    const s3 = tryStrategy3(root);
    const s4 = tryStrategy4();
    const candidates = [s1, s2, s3, s4];

    // Prefer a strategy that captures BOTH USER and CHATGPT messages; otherwise pick the richest result.
    let best = [];
    let bestScore = -1;
    for (const list of candidates) {
      if (!list.length) continue;
      const hasUser = list.some((m) => m.role === "USER");
      const hasAssistant = list.some((m) => m.role === "CHATGPT");
      const score = (hasUser && hasAssistant ? 100000 : 0) + list.length;
      if (score > bestScore) {
        best = list;
        bestScore = score;
      }
    }

    if (best.length > 0 && !best.some((m) => m.role === "CHATGPT")) {
      const s5 = tryStrategy5(best);
      if (s5.some((m) => m.role === "CHATGPT")) {
        best = s5;
      }
    }

    return best;
  }

  function findScrollContainer(root) {
    const sampleMsg =
      (root && root.querySelector('[data-message-author-role], [data-testid^="conversation-turn-"], article')) ||
      null;

    const candidateSet = new Set();
    let cur = sampleMsg || root;
    while (cur && cur !== document.documentElement) {
      candidateSet.add(cur);
      cur = cur.parentElement;
    }
    if (document.scrollingElement) candidateSet.add(document.scrollingElement);
    if (document.documentElement) candidateSet.add(document.documentElement);
    if (document.body) candidateSet.add(document.body);

    if (root) {
      for (const el of root.querySelectorAll(":scope > div, :scope > section, :scope > main, main")) {
        if (!el.closest("nav, aside, form, pre, code")) {
          candidateSet.add(el);
        }
      }
    }

    const scored = [];
    for (const el of candidateSet) {
      if (!el || el.clientHeight < 120) continue;
      const overflow = el.scrollHeight - el.clientHeight;
      if (overflow <= 40) continue;

      const st = getComputedStyle(el);
      const isRootScroller =
        el === document.scrollingElement || el === document.documentElement || el === document.body;
      const hasScrollStyle =
        st.overflowY === "auto" || st.overflowY === "scroll" || st.overflowY === "overlay";
      if (!isRootScroller && !hasScrollStyle && el.scrollTop <= 0) {
        continue;
      }

      let score = overflow;
      if (el.scrollTop > 0) score += 2000000;
      if (sampleMsg && (el === sampleMsg || el.contains(sampleMsg))) score += 1000000;
      if (hasScrollStyle) score += 50000;
      scored.push({ el, score });
    }

    scored.sort((a, b) => b.score - a.score);

    for (const item of scored) {
      const el = item.el;
      const before = el.scrollTop;
      if (before > 0) {
        el.scrollTop = Math.max(0, before - 20);
        const moved = el.scrollTop !== before;
        el.scrollTop = before;
        if (moved) return el;
      } else {
        el.scrollTop = 20;
        const moved = el.scrollTop > 0;
        el.scrollTop = 0;
        if (moved) return el;
      }
    }

    return (
      (scored[0] && scored[0].el) ||
      document.scrollingElement ||
      document.documentElement
    );
  }

  function hasOlderMessagesLoading(root) {
    const statusNodes = root.querySelectorAll(
      '[role="progressbar"], [aria-busy="true"], [role="status"], svg.animate-spin, [class*="animate-spin"]'
    );
    const limit = Math.min(statusNodes.length, 40);
    for (let i = 0; i < limit; i++) {
      const el = statusNodes[i];
      if (el.closest("[data-message-author-role]")) continue;
      const rect = el.getBoundingClientRect();
      if (rect.top < -80 || rect.top > 380) continue;

      if (
        el.getAttribute("role") === "progressbar" ||
        el.getAttribute("aria-busy") === "true" ||
        el.tagName.toLowerCase() === "svg" ||
        (typeof el.className === "string" && el.className.includes("animate-spin"))
      ) {
        return true;
      }

      const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
      if (
        txt.length > 0 &&
        txt.length <= 80 &&
        /loading older|loading earlier|loading previous|loading messages|fetching/i.test(txt)
      ) {
        return true;
      }
    }
    return false;
  }

  function getQuickTopSignature(root) {
    const first =
      root.querySelector("[data-message-author-role]") ||
      root.querySelector('[data-testid^="conversation-turn-"], article') ||
      findTurnHeadings(root)[0]?.el ||
      root.querySelector('.markdown, .prose, .whitespace-pre-wrap');
    if (!first) return "";
    const id = getMessageStableId(first);
    if (id) return id;
    return (first.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80);
  }

  function hasVisibleUnrenderedCode(root) {
    const pres = root.querySelectorAll("pre");
    for (const pre of pres) {
      const rect = pre.getBoundingClientRect();
      if (rect.bottom < -100 || rect.top > window.innerHeight + 100) continue;
      const hasCm = pre.querySelector(".cm-line");
      const codeEl = pre.querySelector("code, .cm-content");
      if (!hasCm && (!codeEl || !(codeEl.textContent || "").trim())) {
        return true;
      }
    }
    return false;
  }

  function buildFastKey(el, role, rawNorm, prevNorm) {
    const stableId = getMessageStableId(el);
    if (stableId) return role + "::" + stableId;
    const head = rawNorm.slice(0, 140);
    if (rawNorm.length <= 25 && prevNorm) {
      return role + "::" + head + "::after:" + prevNorm.slice(0, 50);
    }
    return role + "::" + head;
  }

  function collectSnapshotInto(
    root,
    collected,
    indexByKey,
    atBottom,
    remainingBelow,
    cleanElSet,
    ignoreViewportCutoff
  ) {
    const rawItems = [];

    const roleNodes = root.querySelectorAll("[data-message-author-role]");
    if (roleNodes.length > 0) {
      for (const msgEl of roleNodes) {
        if (msgEl.closest("nav, aside, form")) continue;
        const rawRole = (msgEl.getAttribute("data-message-author-role") || "").toLowerCase();
        if (rawRole !== "user" && rawRole !== "assistant" && rawRole !== "model") continue;
        rawItems.push({ el: msgEl, role: rawRole === "user" ? "USER" : "CHATGPT", mode: "role" });
      }
    }

    const hasBothRoles =
      rawItems.some((x) => x.role === "USER") && rawItems.some((x) => x.role === "CHATGPT");

    if (!hasBothRoles) {
      const turns = root.querySelectorAll('[data-testid^="conversation-turn-"], article');
      const turnItems = [];
      for (const turn of turns) {
        if (turn.closest("nav, aside, form")) continue;
        const headingsInTurn = findTurnHeadings(turn);
        const hasBothHeadings =
          headingsInTurn.some((h) => h.role === "USER") &&
          headingsInTurn.some((h) => h.role === "CHATGPT");
        if (hasBothHeadings) {
          turnItems.length = 0;
          break;
        }
        const label = detectTurnElementRole(turn);
        if (label) turnItems.push({ el: turn, role: label, mode: "turn" });
      }
      if (
        turnItems.some((x) => x.role === "USER") &&
        turnItems.some((x) => x.role === "CHATGPT")
      ) {
        rawItems.length = 0;
        rawItems.push(...turnItems);
      }
    }

    if (
      !(rawItems.some((x) => x.role === "USER") && rawItems.some((x) => x.role === "CHATGPT"))
    ) {
      const snap = extractSnapshotMessages(root);
      for (const rec of snap) {
        if (!ignoreViewportCutoff && !atBottom && remainingBelow > 800 && rec.top > window.innerHeight + 450) {
          continue;
        }
        if (!indexByKey.has(rec.key)) {
          indexByKey.set(rec.key, collected.length);
          collected.push(rec);
          if (rec._el && rec.unrenderedCount === 0 && cleanElSet) {
            cleanElSet.add(rec._el);
          }
        } else {
          const idx = indexByKey.get(rec.key);
          const existing = collected[idx];
          if (
            rec.unrenderedCount < existing.unrenderedCount ||
            (rec.unrenderedCount === existing.unrenderedCount &&
              rec.content.length > existing.content.length)
          ) {
            collected[idx] = rec;
            if (rec._el && rec.unrenderedCount === 0 && cleanElSet) {
              cleanElSet.add(rec._el);
            }
          }
        }
      }
      return;
    }

    let prevNorm = "";
    for (const item of rawItems) {
      const { el, role, mode } = item;

      // O(1) skip before touching layout or .textContent for already cleanly parsed elements.
      if (cleanElSet && cleanElSet.has(el)) {
        continue;
      }

      const stableId = getMessageStableId(el);
      if (stableId) {
        const stableKey = role + "::" + stableId;
        if (indexByKey.has(stableKey)) {
          const existing = collected[indexByKey.get(stableKey)];
          if (existing.unrenderedCount === 0) {
            if (cleanElSet) cleanElSet.add(el);
            continue;
          }
        }
      }

      let topPos = 0;
      if (!ignoreViewportCutoff && !atBottom && remainingBelow > 800) {
        topPos = el.getBoundingClientRect().top;
        if (topPos > window.innerHeight + 450) {
          continue;
        }
      }

      let fastKey = stableId ? role + "::" + stableId : "";
      if (!fastKey) {
        const rawNorm = (el.textContent || "").replace(/\s+/g, " ").trim();
        fastKey = buildFastKey(el, role, rawNorm, prevNorm);
        prevNorm = rawNorm;
        if (indexByKey.has(fastKey)) {
          const existing = collected[indexByKey.get(fastKey)];
          if (existing.unrenderedCount === 0) {
            if (cleanElSet) cleanElSet.add(el);
            continue;
          }
        }
      }

      const localStats = { unrenderedCodeBlocks: 0 };
      let text = extractChildrenBlocks(el, 0, localStats).trim();

      if (mode === "role" && role === "USER") {
        const turnEl = el.closest('article, [data-testid^="conversation-turn-"]');
        if (turnEl) {
          const attachImgs = turnEl.querySelectorAll('img[alt="User attachment"]');
          if (attachImgs.length > 0 && !text.includes("[User attachment]")) {
            const attachments = Array.from(attachImgs).map((img) => {
              const src = img.getAttribute("src") || "";
              return src ? "[User attachment: " + src + "]" : "[User attachment]";
            });
            text = text ? attachments.join("\n") + "\n\n" + text : attachments.join("\n");
          }
        }
      }

      if (!text) continue;

      const rec = {
        key: fastKey,
        role,
        mode,
        content: text,
        top: topPos,
        unrenderedCount: localStats.unrenderedCodeBlocks,
        _el: el
      };

      if (!indexByKey.has(fastKey)) {
        indexByKey.set(fastKey, collected.length);
        collected.push(rec);
      } else {
        const idx = indexByKey.get(fastKey);
        const existing = collected[idx];
        if (
          rec.unrenderedCount < existing.unrenderedCount ||
          (rec.unrenderedCount === existing.unrenderedCount &&
            rec.content.length > existing.content.length)
        ) {
          collected[idx] = rec;
        }
      }

      if (localStats.unrenderedCodeBlocks === 0 && cleanElSet) {
        cleanElSet.add(el);
      }
    }
  }

  function hasUnseenDomNodes(root, cleanElSet, seenFallbackKeys) {
    const nodes = root.querySelectorAll("[data-message-author-role]");
    if (nodes.length > 0) {
      for (const el of nodes) {
        if (!cleanElSet.has(el)) {
          const id = getMessageStableId(el);
          if (!id || !seenFallbackKeys.has(id)) {
            return true;
          }
        }
      }
      return false;
    }
    const turns = root.querySelectorAll('[data-testid^="conversation-turn-"], article');
    for (const el of turns) {
      if (!cleanElSet.has(el)) {
        const id = getMessageStableId(el);
        if (!id || !seenFallbackKeys.has(id)) {
          return true;
        }
      }
    }
    return false;
  }

  async function runFullConversationExport() {
    if (exportState.running) return;
    const origUrl = window.location.href;
    exportState.running = true;
    exportState.cancelRequested = false;
    exportState.phase = "starting";
    exportState.percent = 0;
    exportState.collectedCount = 0;
    exportState.historyStep = 0;
    exportState.startedAt = Date.now();
    exportState.sourceUrl = origUrl;
    exportState.delivered = false;
    exportState.deliveryMessage = "";
    exportState.deliveryError = "";
    exportState.result = null;
    exportState.error = "";
    notifyUiUpdate();

    try {
      if (!isConversationPage()) {
        exportState.phase = "error";
        exportState.error = "Current tab is not a ChatGPT conversation (/c/ or /share/).";
        return;
      }

      const root = findConversationRoot();
      if (!root) {
        exportState.phase = "error";
        exportState.error = "Conversation area not found on this page.";
        return;
      }

      const scroller = findScrollContainer(root);
      const needsScroll =
        (scroller && scroller.scrollHeight > scroller.clientHeight + 80) ||
        hasOlderMessagesLoading(root);

      let finalRecords = [];
      let stillLoadingOlder = false;

      if (!needsScroll) {
        finalRecords = extractSnapshotMessages(root);
      } else {
        const origTop = scroller.scrollTop;

        // Phase 1: Scroll to the top and keep waiting as long as older history chunks load.
        exportState.phase = "loading_history";
        const fastCount = () => {
          const r = root.querySelectorAll("[data-message-author-role]").length;
          return r > 0 ? r : countPotentialMessages(root);
        };
        exportState.collectedCount = fastCount();
        notifyUiUpdate();

        let stableTopTicks = 0;
        let sawHistoryGrowth = false;
        let lastScrollHeight = scroller.scrollHeight;
        let lastFirstSig = getQuickTopSignature(root);
        let lastMsgCount = exportState.collectedCount;
        let lastProgressAt = Date.now();
        let immobilityTicks = 0;

        for (let step = 0; step < 300; step++) {
          if (exportState.cancelRequested) break;
          if (Date.now() - lastProgressAt > 12000) break;

          exportState.historyStep = step + 1;
          notifyUiUpdate();

          if (scroller.scrollTop <= 2 && step > 0) {
            scroller.scrollTop = 60;
            scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
            await sleep(15);
          }
          scroller.scrollTop = 0;
          scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
          await sleep(165);

          let waitTries = 0;
          while (
            !exportState.cancelRequested &&
            hasOlderMessagesLoading(root) &&
            waitTries < 40
          ) {
            lastProgressAt = Date.now();
            await sleep(140);
            waitTries++;
          }

          const firstSig = getQuickTopSignature(root);
          const curHeight = scroller.scrollHeight;
          const curMsgCount = fastCount();
          const loadingNow = hasOlderMessagesLoading(root);
          exportState.collectedCount = curMsgCount;

          const grew =
            curHeight !== lastScrollHeight ||
            firstSig !== lastFirstSig ||
            curMsgCount !== lastMsgCount;

          if (grew || loadingNow) {
            if (grew) sawHistoryGrowth = true;
            lastProgressAt = Date.now();
            stableTopTicks = 0;
            immobilityTicks = 0;
          } else if (origTop > 40 && scroller.scrollTop >= origTop - 5) {
            immobilityTicks++;
            if (immobilityTicks >= 3) break;
          } else if (scroller.scrollTop <= 5) {
            immobilityTicks = 0;
            stableTopTicks++;
            const requiredStable = sawHistoryGrowth ? 4 : 2;
            if (stableTopTicks >= requiredStable) break;
          } else {
            stableTopTicks = 0;
          }

          lastScrollHeight = curHeight;
          lastFirstSig = firstSig;
          lastMsgCount = curMsgCount;
        }

        stillLoadingOlder = hasOlderMessagesLoading(root);

        // Phase 2: Instant full-DOM extraction first, then targeted code/virtualization handling.
        exportState.phase = "collecting";
        notifyUiUpdate();
        const collected = [];
        const indexByKey = new Map();
        const cleanElSet = new WeakSet();

        scroller.scrollTop = 0;
        await nextFrame(25);

        collectSnapshotInto(root, collected, indexByKey, true, 0, cleanElSet, true);
        exportState.collectedCount = collected.length;
        exportState.percent = 35;

        const seenStableIds = new Set();
        for (const rec of collected) {
          if (rec._el) {
            const sid = getMessageStableId(rec._el);
            if (sid) seenStableIds.add(sid);
          }
        }

        // Quick 3-point probe to check if ChatGPT virtualizes off-screen turns or already has everything in DOM.
        const probeMax = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        let isVirtualized = false;
        if (probeMax > scroller.clientHeight && collected.length > 0 && !exportState.cancelRequested) {
          for (const ratio of [0.33, 0.66, 1]) {
            if (exportState.cancelRequested) break;
            scroller.scrollTop = Math.round(probeMax * ratio);
            await sleep(35);
            if (hasUnseenDomNodes(root, cleanElSet, seenStableIds)) {
              isVirtualized = true;
              break;
            }
          }
        }

        if (!isVirtualized && collected.length > 0) {
          // Fast path: all messages already in DOM; only scroll to unrendered code blocks if any exist.
          const unrenderedIndices = [];
          for (let idx = 0; idx < collected.length; idx++) {
            if (collected[idx].unrenderedCount > 0 && collected[idx]._el) {
              unrenderedIndices.push(idx);
            }
          }

          for (let j = 0; j < unrenderedIndices.length; j++) {
            if (exportState.cancelRequested) break;
            const idx = unrenderedIndices[j];
            const rec = collected[idx];
            exportState.percent = 40 + Math.round(((j + 1) / unrenderedIndices.length) * 58);
            notifyUiUpdate();

            try {
              rec._el.scrollIntoView({ block: "center" });
            } catch {
              // Ignore detached element edge case.
            }
            await sleep(55);
            if (hasVisibleUnrenderedCode(root)) {
              await sleep(75);
            }

            const localStats = { unrenderedCodeBlocks: 0 };
            const refreshed = extractChildrenBlocks(rec._el, 0, localStats).trim();
            if (
              refreshed &&
              (localStats.unrenderedCodeBlocks < rec.unrenderedCount ||
                (localStats.unrenderedCodeBlocks === rec.unrenderedCount &&
                  refreshed.length > rec.content.length))
            ) {
              collected[idx] = {
                ...rec,
                content: refreshed,
                unrenderedCount: localStats.unrenderedCodeBlocks
              };
            }
          }
        } else {
          // Virtualized fallback: ordered overlapping top-to-bottom sweep with O(1) WeakSet cache.
          let pos = 0;
          let prevScrollTop = -1;
          let stuckTicks = 0;

          for (let iter = 0; iter < 800; iter++) {
            if (exportState.cancelRequested) break;

            scroller.scrollTop = pos;
            await nextFrame(25);
            await sleep(35);

            if (hasVisibleUnrenderedCode(root)) {
              await sleep(65);
            }

            const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
            const atBottom = scroller.scrollTop >= maxScroll - 30;
            const remainingBelow = maxScroll - scroller.scrollTop;

            collectSnapshotInto(root, collected, indexByKey, atBottom, remainingBelow, cleanElSet, false);

            exportState.collectedCount = collected.length;
            exportState.percent = maxScroll > 0
              ? Math.min(99, Math.round((scroller.scrollTop / maxScroll) * 100))
              : 100;
            notifyUiUpdate();

            if (atBottom) {
              await sleep(100);
              const finalMax = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
              if (finalMax > maxScroll + 40 && !exportState.cancelRequested) {
                pos = Math.min(finalMax, scroller.scrollTop + Math.max(320, Math.floor(scroller.clientHeight * 0.9)));
                prevScrollTop = scroller.scrollTop;
                continue;
              }
              collectSnapshotInto(root, collected, indexByKey, true, 0, cleanElSet, false);
              exportState.collectedCount = collected.length;
              break;
            }

            const stepPx = Math.max(360, Math.floor(scroller.clientHeight * 0.9));
            if (Math.abs(scroller.scrollTop - prevScrollTop) < 5) {
              stuckTicks++;
              if (stuckTicks >= 3) break;
              pos = Math.min(maxScroll, pos + stepPx);
            } else {
              stuckTicks = 0;
              pos = Math.min(maxScroll, scroller.scrollTop + stepPx);
            }
            prevScrollTop = scroller.scrollTop;
          }
        }

        scroller.scrollTop = origTop;
        finalRecords = collected.length > 0 ? collected : extractSnapshotMessages(root);
      }

      if (origUrl !== window.location.href) {
        lastKnownUrl = window.location.href;
      }

      if (!finalRecords.length) {
        const diag =
          "mains=" + document.querySelectorAll("main").length +
          ", roles=" + document.querySelectorAll("[data-message-author-role]").length +
          ", turns=" + document.querySelectorAll('[data-testid^="conversation-turn-"], article').length +
          ", headings=" + findTurnHeadings(document.body).length +
          ", md=" + findMarkdownAndBubbleNodes(document.body).length;
        exportState.phase = "error";
        exportState.error = "No conversation messages were found in the current DOM (" + diag + ").";
        return;
      }

      const messages = finalRecords.map((r) => ({ role: r.role, content: r.content }));
      const userCount = messages.filter((m) => m.role === "USER").length;
      const assistantCount = messages.filter((m) => m.role === "CHATGPT").length;
      const remainingUnrendered = finalRecords.reduce((acc, r) => acc + r.unrenderedCount, 0);

      const reasons = [];
      if (exportState.cancelRequested) {
        reasons.push("export was stopped early by user");
      }
      if (stillLoadingOlder) {
        reasons.push("older messages were still loading at the top");
      }
      if (remainingUnrendered > 0) {
        reasons.push(remainingUnrendered + " code block(s) stayed unrendered in the DOM");
      }
      if (userCount > 0 && assistantCount === 0) {
        const rolesAttr = Array.from(root.querySelectorAll("[data-message-author-role]"))
          .map((e) => e.getAttribute("data-message-author-role"))
          .slice(0, 6)
          .join(",");
        const hCount = findTurnHeadings(root).map((h) => h.role).slice(0, 6).join(",");
        reasons.push(
          "no CHATGPT responses matched (roles=[" + rolesAttr + "], headings=[" + hCount + "], md=" +
            root.querySelectorAll('.markdown, .prose, [class*="markdown"]').length + ")"
        );
      }

      exportState.percent = 100;
      exportState.collectedCount = messages.length;
      exportState.phase = "done";
      exportState.sourceUrl = window.location.href;
      exportState.result = {
        ok: true,
        extractorVersion: EXTRACTOR_VERSION,
        title: getConversationTitle(),
        sourceUrl: window.location.href,
        messages,
        totalCount: messages.length,
        userCount,
        assistantCount,
        cancelled: Boolean(exportState.cancelRequested),
        partialLoaded: reasons.length > 0,
        partialNote: reasons.length
          ? "Only currently available messages were exported (" + reasons.join("; ") + ")."
          : ""
      };
      if (!exportState.result.cancelled) {
        lastCachedTabContent = exportState.result;
      }
    } catch (err) {
      exportState.phase = "error";
      exportState.error =
        err && err.message ? err.message : "Unexpected error while reading the conversation.";
    } finally {
      exportState.running = false;
      notifyUiUpdate();
      scheduleBackgroundDeliveryIfNeeded();
    }
  }

  function inspectConversation() {
    if (!isConversationPage()) {
      return {
        ok: false,
        extractorVersion: EXTRACTOR_VERSION,
        isConversation: false,
        error: "Open a ChatGPT conversation (/c/ or /share/) on chatgpt.com to export."
      };
    }

    const root = findConversationRoot();
    if (!root) {
      return {
        ok: false,
        extractorVersion: EXTRACTOR_VERSION,
        isConversation: true,
        error: "Could not find the conversation container on this page."
      };
    }

    return {
      ok: true,
      extractorVersion: EXTRACTOR_VERSION,
      isConversation: true,
      title: getConversationTitle(),
      loadedCount: countPotentialMessages(root)
    };
  }

  function resetStateIfNavigated() {
    if (exportState.running) return;
    if (window.location.href !== lastKnownUrl) {
      lastKnownUrl = window.location.href;
      lastCachedTabContent = null;
      if (exportState.sourceUrl && exportState.sourceUrl !== window.location.href) {
        exportState.phase = "idle";
        exportState.percent = 0;
        exportState.collectedCount = 0;
        exportState.historyStep = 0;
        exportState.startedAt = 0;
        exportState.activeJob = null;
        exportState.delivered = false;
        exportState.deliveryMessage = "";
        exportState.deliveryError = "";
        exportState.result = null;
        exportState.error = "";
      }
    }
  }

  function sanitizeFilenameLocal(rawTitle, ext) {
    let cleaned = (rawTitle || "")
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^[.\s]+|[.\s]+$/g, "");
    if (!cleaned) cleaned = "ChatGPT_Conversation";
    if (cleaned.length > 100) cleaned = cleaned.slice(0, 100).trim();
    return cleaned + "." + ext;
  }

  function formatExportDateLocal(date) {
    return date.toLocaleString(undefined, {
      year: "numeric",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit"
    });
  }

  function buildTxtLocal(data) {
    const lines = [
      "CHATGPT CONVERSATION EXPORT",
      "",
      "Title: " + data.title,
      "Export Date: " + formatExportDateLocal(new Date())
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

  function buildMarkdownLocal(data) {
    const lines = [
      "# " + data.title,
      "",
      "- **Exported:** " + formatExportDateLocal(new Date()),
      "- **Messages:** " +
        data.totalCount +
        " (" +
        data.userCount +
        " user, " +
        data.assistantCount +
        " ChatGPT)"
    ];
    if (data.sourceUrl) lines.push("- **Source:** " + data.sourceUrl);
    if (data.partialLoaded && data.partialNote) {
      lines.push("", "> **Note:** " + data.partialNote);
    }
    lines.push("", "---");
    for (const msg of data.messages) {
      lines.push("", msg.role === "USER" ? "## User" : "## ChatGPT", "", msg.content, "", "---");
    }
    return lines.join("\n") + "\n";
  }

  function buildJsonLocal(data) {
    return (
      JSON.stringify(
        {
          title: data.title,
          exportedAt: new Date().toISOString(),
          sourceUrl: data.sourceUrl || null,
          totalCount: data.totalCount,
          userCount: data.userCount,
          assistantCount: data.assistantCount,
          partialLoaded: Boolean(data.partialLoaded),
          partialNote: data.partialNote || "",
          messages: data.messages
        },
        null,
        2
      ) + "\n"
    );
  }

  function formatContentLocal(data, fmt) {
    if (fmt === "md") return buildMarkdownLocal(data);
    if (fmt === "json") return buildJsonLocal(data);
    return buildTxtLocal(data);
  }

  function textToBase64Url(text, mimeType) {
    const bytes = new TextEncoder().encode(text);
    const chunkSize = 0x8000;
    const chunks = [];
    for (let i = 0; i < bytes.length; i += chunkSize) {
      chunks.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize)));
    }
    return "data:" + mimeType + ";base64," + btoa(chunks.join(""));
  }

  function triggerBlobDownloadFallback(filename, text, mimeType) {
    const blob = new Blob([text], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(url);
      a.remove();
    }, 5000);
  }

  async function deliverJobInContent(data, job) {
    if (!data || !job || exportState.delivered) return;

    const fmt = job.format || "txt";
    const mode = job.mode || "download";
    exportState.deliveryError = "";

    try {
      if (mode === "copy") {
        const copyFmt = fmt === "pdf" ? "md" : fmt;
        const content = formatContentLocal(data, copyFmt);
        await navigator.clipboard.writeText(content);
        exportState.delivered = true;
        exportState.deliveryMessage =
          "Copied " +
          data.totalCount +
          " messages as " +
          copyFmt.toUpperCase() +
          (fmt === "pdf" ? " (Markdown)" : "") +
          "!";
        notifyUiUpdate();
        return;
      }

      if (fmt === "pdf") {
        const res = await chrome.runtime.sendMessage({ action: "openPrintView" });
        if (!res || !res.ok) {
          throw new Error((res && res.error) || "Could not open PDF print tab.");
        }
        exportState.delivered = true;
        exportState.deliveryMessage =
          "Opened printable PDF view for " + data.totalCount + " messages.";
        notifyUiUpdate();
        return;
      }

      const mimeMap = {
        txt: "text/plain;charset=utf-8",
        md: "text/markdown;charset=utf-8",
        json: "application/json;charset=utf-8"
      };
      const mimeType = mimeMap[fmt] || mimeMap.txt;
      const filename = sanitizeFilenameLocal(data.title, fmt);
      const content = formatContentLocal(data, fmt);

      let downloadedViaBg = false;
      if (content.length < 15000000) {
        try {
          const dataUrl = textToBase64Url(content, mimeType);
          const bgRes = await chrome.runtime.sendMessage({
            action: "downloadDataUrl",
            url: dataUrl,
            filename
          });
          if (bgRes && bgRes.ok) downloadedViaBg = true;
        } catch {
          downloadedViaBg = false;
        }
      }

      if (!downloadedViaBg) {
        triggerBlobDownloadFallback(filename, content, mimeType);
      }

      exportState.delivered = true;
      exportState.deliveryMessage =
        (data.partialLoaded ? "Exported " : "Exported full chat (") +
        data.totalCount +
        (data.partialLoaded ? " messages" : " messages)") +
        ' to "' +
        filename +
        '".';
      notifyUiUpdate();
    } catch (err) {
      exportState.deliveryError =
        err && err.message ? err.message : "Could not finish export delivery.";
      notifyUiUpdate();
    }
  }

  function scheduleBackgroundDeliveryIfNeeded() {
    if (exportState.phase !== "done" || !exportState.result || exportState.delivered) {
      return;
    }
    const job = exportState.activeJob;
    if (!job) return;

    if (job.source === "inline") {
      deliverJobInContent(exportState.result, job);
      return;
    }

    setTimeout(() => {
      if (
        exportState.phase === "done" &&
        exportState.result &&
        !exportState.delivered &&
        exportState.activeJob === job
      ) {
        deliverJobInContent(exportState.result, job);
      }
    }, 700);
  }

  function startExportWithJob(job) {
    exportState.activeJob = {
      mode: job && job.mode ? job.mode : "download",
      format: job && job.format ? job.format : "txt",
      source: job && job.source ? job.source : "toolbar"
    };
    exportState.delivered = false;
    exportState.deliveryMessage = "";
    exportState.deliveryError = "";

    if (
      !exportState.running &&
      lastCachedTabContent &&
      exportState.sourceUrl === window.location.href &&
      job &&
      job.useCache !== false
    ) {
      exportState.phase = "done";
      exportState.percent = 100;
      exportState.collectedCount = lastCachedTabContent.totalCount;
      exportState.result = lastCachedTabContent;
      exportState.error = "";
      notifyUiUpdate();
      if (exportState.activeJob.source === "inline") {
        deliverJobInContent(lastCachedTabContent, exportState.activeJob);
      }
      return;
    }

    if (!exportState.running) {
      runFullConversationExport();
    }
  }

  window.__chatgptExporterListener = (request, _sender, sendResponse) => {
    try {
      if (!request || !request.action) return;
      resetStateIfNavigated();

      if (request.action === "inspect") {
        sendResponse(inspectConversation());
      } else if (request.action === "startExport") {
        startExportWithJob({
          mode: request.mode || "download",
          format: request.format || "txt",
          source: request.source || "toolbar",
          useCache: false
        });
        sendResponse({
          ok: true,
          extractorVersion: EXTRACTOR_VERSION,
          running: exportState.running,
          phase: exportState.phase
        });
      } else if (request.action === "stopExport") {
        exportState.cancelRequested = true;
        sendResponse({
          ok: true,
          extractorVersion: EXTRACTOR_VERSION,
          running: exportState.running,
          phase: exportState.phase
        });
      } else if (request.action === "markDelivered") {
        exportState.delivered = true;
        if (request.message) exportState.deliveryMessage = request.message;
        notifyUiUpdate();
        sendResponse({ ok: true, extractorVersion: EXTRACTOR_VERSION });
      } else if (request.action === "getExportStatus") {
        sendResponse({
          ok: true,
          extractorVersion: EXTRACTOR_VERSION,
          running: exportState.running,
          phase: exportState.phase,
          percent: exportState.percent,
          collectedCount: exportState.collectedCount,
          historyStep: exportState.historyStep,
          elapsedMs: exportState.startedAt ? Date.now() - exportState.startedAt : 0,
          activeJob: exportState.activeJob,
          delivered: exportState.delivered,
          deliveryMessage: exportState.deliveryMessage,
          deliveryError: exportState.deliveryError,
          result: exportState.result,
          error: exportState.error
        });
      } else if (request.action === "export") {
        const root = findConversationRoot();
        const recs = root ? extractSnapshotMessages(root) : [];
        sendResponse({
          ok: recs.length > 0,
          extractorVersion: EXTRACTOR_VERSION,
          title: getConversationTitle(),
          messages: recs.map((r) => ({ role: r.role, content: r.content })),
          totalCount: recs.length,
          userCount: recs.filter((r) => r.role === "USER").length,
          assistantCount: recs.filter((r) => r.role === "CHATGPT").length,
          partialLoaded: false,
          partialNote: "",
          error: recs.length ? "" : "No conversation messages were found in the current DOM."
        });
      }
    } catch (err) {
      sendResponse({
        ok: false,
        extractorVersion: EXTRACTOR_VERSION,
        error: err && err.message ? err.message : "Unexpected error while reading the page."
      });
    }
  };

  chrome.runtime.onMessage.addListener(window.__chatgptExporterListener);

  // ---------------- Inline Composer Button (left of Think) + Shadow DOM Popover ----------------

  const INLINE_HOST_ID = "cgpt-exporter-inline-btn-host";
  const POPOVER_HOST_ID = "cgpt-exporter-popover-host";

  const FORMAT_LABELS_LOCAL = {
    txt: "Export TXT",
    md: "Export MD",
    json: "Export JSON",
    pdf: "Export PDF"
  };

  let inlineHost = null;
  let inlineBtn = null;
  let inlineDot = null;
  let inlineLabel = null;
  let popoverHost = null;
  let popoverOpen = false;
  let popEls = null;
  let uiTicker = null;
  let domObserver = null;
  let mountScheduled = false;

  function detectDarkTheme() {
    if (document.documentElement.classList.contains("dark")) return true;
    const scheme = (document.documentElement.style.colorScheme || "").toLowerCase();
    if (scheme === "dark") return true;
    const bg = getComputedStyle(document.body).backgroundColor || "";
    const nums = bg.match(/\d+/g);
    if (nums && nums.length >= 3) {
      return Number(nums[0]) + Number(nums[1]) + Number(nums[2]) < 380;
    }
    return true;
  }

  function findComposerAnchor() {
    const input = document.querySelector(
      'form #prompt-textarea, form textarea, form [contenteditable="true"]'
    );
    const form = (input && input.closest("form")) || document.querySelector("main form");
    if (!form) return null;

    const buttons = Array.from(form.querySelectorAll('button, [role="button"]')).filter(
      (b) => !b.closest("#" + INLINE_HOST_ID) && !b.closest("#" + POPOVER_HOST_ID)
    );

    let target = buttons.find((b) => {
      const txt = (b.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
      const aria = (b.getAttribute("aria-label") || "").trim().toLowerCase();
      return txt === "think" || /^think\b/.test(txt) || /\bthink\b/.test(aria);
    });

    if (!target) {
      target = buttons.find((b) => {
        const testId = (b.getAttribute("data-testid") || "").toLowerCase();
        const aria = (b.getAttribute("aria-label") || "").toLowerCase();
        return (
          testId.includes("speech") ||
          testId.includes("send-button") ||
          aria.includes("dictate") ||
          aria.includes("voice") ||
          aria.includes("send")
        );
      });
    }

    if (!target || !target.parentElement) return null;

    let slot = target;
    let parent = target.parentElement;
    if (
      parent !== form &&
      parent.parentElement &&
      parent.querySelectorAll('button, [role="button"]').length === 1 &&
      getComputedStyle(parent.parentElement).display.includes("flex")
    ) {
      slot = parent;
      parent = parent.parentElement;
    }

    return { parent, beforeNode: slot };
  }

  function ensureInlineButtonHost() {
    if (!inlineHost) {
      inlineHost = document.createElement("span");
      inlineHost.id = INLINE_HOST_ID;
      inlineHost.style.cssText =
        "display:inline-flex;align-items:center;flex-shrink:0;margin-right:4px;";
      const shadow = inlineHost.attachShadow({ mode: "open" });

      const style = document.createElement("style");
      style.textContent = `
        :host { display: inline-flex; align-items: center; }
        .cgpt-exp-trigger {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          height: 32px;
          padding: 0 10px;
          border-radius: 9999px;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
          font-size: 13px;
          font-weight: 500;
          line-height: 1;
          cursor: pointer;
          transition: background 0.15s ease, border-color 0.15s ease;
          border: 1px solid rgba(255, 255, 255, 0.16);
          background: transparent;
          color: rgba(255, 255, 255, 0.88);
          white-space: nowrap;
        }
        .cgpt-exp-trigger:hover {
          background: rgba(255, 255, 255, 0.1);
        }
        .cgpt-exp-trigger.light {
          border-color: rgba(15, 23, 42, 0.16);
          color: #0f172a;
        }
        .cgpt-exp-trigger.light:hover {
          background: rgba(15, 23, 42, 0.06);
        }
        .cgpt-exp-trigger.running {
          border-color: #10a37f;
          background: rgba(16, 163, 127, 0.16);
        }
        .cgpt-exp-dot {
          width: 7px;
          height: 7px;
          border-radius: 999px;
          background: #10a37f;
          display: none;
          animation: cgptExpPulse 1s infinite ease-in-out;
        }
        .cgpt-exp-trigger.running .cgpt-exp-dot {
          display: inline-block;
        }
        @keyframes cgptExpPulse {
          0%, 100% { opacity: 1; transform: scale(1); }
          50% { opacity: 0.45; transform: scale(0.8); }
        }
        svg {
          width: 15px;
          height: 15px;
          flex-shrink: 0;
        }
      `;

      inlineBtn = document.createElement("button");
      inlineBtn.type = "button";
      inlineBtn.className = "cgpt-exp-trigger";
      inlineBtn.title = "Open ChatGPT Conversation Exporter";

      inlineDot = document.createElement("span");
      inlineDot.className = "cgpt-exp-dot";

      const svgNS = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(svgNS, "svg");
      svg.setAttribute("viewBox", "0 0 24 24");
      svg.setAttribute("fill", "none");
      svg.setAttribute("stroke", "currentColor");
      svg.setAttribute("stroke-width", "2");
      svg.setAttribute("stroke-linecap", "round");
      svg.setAttribute("stroke-linejoin", "round");
      const p1 = document.createElementNS(svgNS, "path");
      p1.setAttribute("d", "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4");
      const p2 = document.createElementNS(svgNS, "polyline");
      p2.setAttribute("points", "7 10 12 15 17 10");
      const p3 = document.createElementNS(svgNS, "line");
      p3.setAttribute("x1", "12");
      p3.setAttribute("y1", "15");
      p3.setAttribute("x2", "12");
      p3.setAttribute("y2", "3");
      svg.append(p1, p2, p3);

      inlineLabel = document.createElement("span");
      inlineLabel.textContent = "Export";

      inlineBtn.append(inlineDot, svg, inlineLabel);
      inlineBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        togglePopover();
      });

      shadow.append(style, inlineBtn);
    }
    return inlineHost;
  }

  function ensurePopoverHost() {
    if (!popoverHost) {
      popoverHost = document.createElement("div");
      popoverHost.id = POPOVER_HOST_ID;
      popoverHost.style.cssText =
        "position:fixed;z-index:2147483640;display:none;";
      const shadow = popoverHost.attachShadow({ mode: "open" });

      const style = document.createElement("style");
      style.textContent = `
        * { box-sizing: border-box; margin: 0; padding: 0; }
        .card {
          width: 320px;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
          background: #ffffff;
          color: #0f172a;
          border: 1px solid #cbd5e1;
          border-radius: 12px;
          padding: 14px;
          box-shadow: 0 12px 32px rgba(15, 23, 42, 0.24);
        }
        .header {
          display: flex;
          align-items: center;
          gap: 10px;
          margin-bottom: 12px;
        }
        .badge {
          width: 34px;
          height: 34px;
          border-radius: 8px;
          background: #10a37f;
          color: #ffffff;
          font-size: 11px;
          font-weight: 700;
          display: flex;
          align-items: center;
          justify-content: center;
          letter-spacing: 0.5px;
          flex-shrink: 0;
        }
        .title-wrap { flex: 1; min-width: 0; }
        .app-title { font-size: 13.5px; font-weight: 600; line-height: 1.25; color: #0f172a; }
        .subtitle { font-size: 11px; color: #64748b; margin-top: 2px; }
        .close-btn {
          border: none;
          background: transparent;
          color: #64748b;
          font-size: 18px;
          line-height: 1;
          width: 24px;
          height: 24px;
          border-radius: 6px;
          cursor: pointer;
          flex-shrink: 0;
        }
        .close-btn:hover { background: #f1f5f9; color: #0f172a; }
        .info-box {
          background: #f8fafc;
          border: 1px solid #e2e8f0;
          border-radius: 8px;
          padding: 10px;
          margin-bottom: 12px;
          display: flex;
          flex-direction: column;
          gap: 6px;
        }
        .info-row {
          display: flex;
          justify-content: space-between;
          align-items: baseline;
          gap: 10px;
          font-size: 12px;
        }
        .format-row { align-items: center; margin-top: 2px; }
        .label { color: #64748b; flex-shrink: 0; }
        .value {
          font-weight: 500;
          color: #0f172a;
          text-align: right;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .muted { color: #64748b; font-weight: 400; }
        .format-select {
          border: 1px solid #cbd5e1;
          border-radius: 6px;
          background: #ffffff;
          color: #0f172a;
          font-size: 12px;
          font-weight: 500;
          padding: 4px 8px;
          cursor: pointer;
          outline: none;
        }
        .format-select:focus { border-color: #10a37f; }
        .actions { display: flex; gap: 8px; }
        .export-btn {
          flex: 1;
          border: none;
          border-radius: 8px;
          padding: 10px 12px;
          font-size: 13px;
          font-weight: 600;
          background: #10a37f;
          color: #ffffff;
          cursor: pointer;
        }
        .export-btn:hover:not(:disabled) { background: #0d8c6d; }
        .export-btn:disabled { background: #cbd5e1; color: #475569; cursor: not-allowed; }
        .copy-btn {
          border: 1px solid #cbd5e1;
          border-radius: 8px;
          padding: 10px 12px;
          font-size: 13px;
          font-weight: 600;
          background: #ffffff;
          color: #0f172a;
          cursor: pointer;
          flex-shrink: 0;
        }
        .copy-btn:hover:not(:disabled) { background: #f1f5f9; border-color: #94a3b8; }
        .copy-btn:disabled { background: #f8fafc; color: #94a3b8; border-color: #e2e8f0; cursor: not-allowed; }
        .status, .warning {
          margin-top: 10px;
          padding: 8px 10px;
          border-radius: 7px;
          font-size: 12px;
          line-height: 1.4;
          word-break: break-word;
        }
        .status.success { background: #ecfdf5; color: #065f46; border: 1px solid #a7f3d0; }
        .status.error { background: #fef2f2; color: #991b1b; border: 1px solid #fecaca; }
        .status.info { background: #eff6ff; color: #1e40af; border: 1px solid #bfdbfe; }
        .warning { background: #fffbeb; color: #92400e; border: 1px solid #fde68a; }
        .hidden { display: none; }
      `;

      const card = document.createElement("div");
      card.className = "card";
      card.innerHTML = `
        <div class="header">
          <div class="badge" aria-hidden="true">EXP</div>
          <div class="title-wrap">
            <div class="app-title">ChatGPT Conversation Exporter</div>
            <div class="subtitle">Fast local DOM export</div>
          </div>
          <button class="close-btn" type="button" aria-label="Close">×</button>
        </div>
        <div class="info-box">
          <div class="info-row">
            <span class="label">Conversation</span>
            <span class="value" id="p-title"></span>
          </div>
          <div class="info-row">
            <span class="label">Messages</span>
            <span class="value muted" id="p-count">—</span>
          </div>
          <div class="info-row format-row">
            <label class="label" for="p-format">Format</label>
            <select class="format-select" id="p-format">
              <option value="txt">Plain Text (.txt)</option>
              <option value="md">Markdown (.md)</option>
              <option value="json">JSON (.json)</option>
              <option value="pdf">PDF (Save as PDF)</option>
            </select>
          </div>
        </div>
        <div class="actions">
          <button class="export-btn" id="p-export" type="button">Export TXT</button>
          <button class="copy-btn" id="p-copy" type="button">Copy</button>
        </div>
        <p class="status hidden" id="p-status" role="status"></p>
        <p class="warning hidden" id="p-warning" role="note"></p>
      `;

      shadow.append(style, card);
      document.body.appendChild(popoverHost);

      popEls = {
        closeBtn: shadow.querySelector(".close-btn"),
        titleEl: shadow.getElementById("p-title"),
        countEl: shadow.getElementById("p-count"),
        formatSelect: shadow.getElementById("p-format"),
        exportBtn: shadow.getElementById("p-export"),
        copyBtn: shadow.getElementById("p-copy"),
        statusEl: shadow.getElementById("p-status"),
        warningEl: shadow.getElementById("p-warning")
      };

      popEls.closeBtn.addEventListener("click", () => closePopover());
      popEls.formatSelect.addEventListener("change", () => {
        if (!exportState.running) {
          popEls.exportBtn.textContent =
            FORMAT_LABELS_LOCAL[popEls.formatSelect.value] || "Export TXT";
        }
      });

      popEls.exportBtn.addEventListener("click", () => {
        if (exportState.running) return;
        startExportWithJob({
          mode: "download",
          format: popEls.formatSelect.value,
          source: "inline",
          useCache: true
        });
        syncInlineAndPopoverUi();
      });

      popEls.copyBtn.addEventListener("click", () => {
        if (exportState.running) {
          exportState.cancelRequested = true;
          popEls.copyBtn.disabled = true;
          popEls.copyBtn.textContent = "Stopping...";
          return;
        }
        startExportWithJob({
          mode: "copy",
          format: popEls.formatSelect.value,
          source: "inline",
          useCache: true
        });
        syncInlineAndPopoverUi();
      });
    }
    return popoverHost;
  }

  function positionPopover() {
    if (!popoverHost || !inlineBtn || !popoverOpen) return;
    const rect = inlineBtn.getBoundingClientRect();
    const popRect = popoverHost.getBoundingClientRect();
    const width = popRect.width || 320;
    const height = popRect.height || 260;

    let left = rect.right - width;
    left = Math.max(8, Math.min(left, window.innerWidth - width - 8));

    let top = rect.top - height - 10;
    if (top < 8) {
      top = Math.min(window.innerHeight - height - 8, rect.bottom + 10);
    }

    popoverHost.style.left = Math.round(left) + "px";
    popoverHost.style.top = Math.round(Math.max(8, top)) + "px";
  }

  function openPopover() {
    resetStateIfNavigated();
    ensurePopoverHost();
    popoverOpen = true;
    popoverHost.style.display = "block";
    if (exportState.activeJob && exportState.activeJob.format && popEls) {
      popEls.formatSelect.value = exportState.activeJob.format;
    }
    syncInlineAndPopoverUi();
    positionPopover();
  }

  function closePopover() {
    popoverOpen = false;
    if (popoverHost) {
      popoverHost.style.display = "none";
    }
  }

  function togglePopover() {
    if (popoverOpen) {
      closePopover();
    } else {
      openPopover();
    }
  }

  function setPopStatus(text, type) {
    if (!popEls) return;
    if (!text) {
      popEls.statusEl.textContent = "";
      popEls.statusEl.className = "status hidden";
      return;
    }
    popEls.statusEl.textContent = text;
    popEls.statusEl.className = "status " + type;
  }

  function setPopWarning(text) {
    if (!popEls) return;
    if (!text) {
      popEls.warningEl.textContent = "";
      popEls.warningEl.className = "warning hidden";
      return;
    }
    popEls.warningEl.textContent = text;
    popEls.warningEl.className = "warning";
  }

  function syncInlineAndPopoverUi() {
    resetStateIfNavigated();

    if (inlineBtn && inlineLabel) {
      const light = !detectDarkTheme();
      inlineBtn.classList.toggle("light", light);
      inlineBtn.classList.toggle("running", exportState.running);

      if (exportState.running) {
        if (exportState.phase === "loading_history") {
          inlineLabel.textContent =
            "Loading" + (exportState.collectedCount ? " (" + exportState.collectedCount + ")" : "...");
        } else if (exportState.phase === "collecting") {
          inlineLabel.textContent = "Exporting " + exportState.percent + "%";
        } else {
          inlineLabel.textContent = "Starting...";
        }
      } else {
        inlineLabel.textContent = "Export";
      }
    }

    if (!popoverOpen || !popEls) return;

    const info = inspectConversation();
    if (!info.ok) {
      popEls.titleEl.textContent = "Not a ChatGPT conversation";
      popEls.countEl.textContent = "—";
      popEls.exportBtn.disabled = true;
      popEls.copyBtn.disabled = true;
      popEls.formatSelect.disabled = true;
      setPopStatus(info.error || "Open a ChatGPT conversation.", "error");
      setPopWarning("");
      return;
    }

    popEls.titleEl.textContent = info.title;
    popEls.titleEl.title = info.title;

    const secs = Math.max(0, Math.round((exportState.startedAt ? Date.now() - exportState.startedAt : 0) / 1000));

    if (exportState.running) {
      popEls.formatSelect.disabled = true;
      popEls.exportBtn.disabled = true;
      popEls.exportBtn.textContent =
        exportState.activeJob && exportState.activeJob.mode === "copy"
          ? "Collecting..."
          : "Exporting...";
      popEls.copyBtn.disabled = exportState.cancelRequested;
      popEls.copyBtn.textContent = exportState.cancelRequested ? "Stopping..." : "Stop";

      if (exportState.phase === "loading_history") {
        popEls.countEl.textContent = (exportState.collectedCount || info.loadedCount) + " loaded";
        popEls.countEl.classList.remove("muted");
        setPopStatus(
          "Loading history (step " +
            (exportState.historyStep || 1) +
            ", " +
            (exportState.collectedCount || 0) +
            " msgs, " +
            secs +
            "s)...",
          "info"
        );
      } else if (exportState.phase === "collecting") {
        popEls.countEl.textContent = exportState.collectedCount + " collected";
        popEls.countEl.classList.remove("muted");
        setPopStatus(
          "Collecting chat: " +
            exportState.percent +
            "% (" +
            exportState.collectedCount +
            " msgs, " +
            secs +
            "s)...",
          "info"
        );
      } else {
        setPopStatus("Starting scan... (" + secs + "s)", "info");
      }
      setPopWarning("");
      positionPopover();
      return;
    }

    popEls.formatSelect.disabled = false;
    popEls.exportBtn.disabled = false;
    popEls.exportBtn.textContent =
      FORMAT_LABELS_LOCAL[popEls.formatSelect.value] || "Export TXT";
    popEls.copyBtn.disabled = false;
    popEls.copyBtn.textContent = "Copy";

    if (exportState.phase === "done" && exportState.result) {
      const res = exportState.result;
      popEls.countEl.textContent =
        res.totalCount + " (" + res.userCount + " user, " + res.assistantCount + " ChatGPT)";
      popEls.countEl.classList.remove("muted");

      if (exportState.deliveryError) {
        setPopStatus(exportState.deliveryError, "error");
      } else if (exportState.deliveryMessage) {
        setPopStatus(exportState.deliveryMessage, "success");
      } else {
        setPopStatus("Ready: " + res.totalCount + " messages collected.", "success");
      }
      setPopWarning(res.partialLoaded ? res.partialNote : "");
    } else if (exportState.phase === "error") {
      popEls.countEl.textContent = info.loadedCount + " visible now";
      popEls.countEl.classList.add("muted");
      setPopStatus(exportState.error || "Failed to export conversation.", "error");
      setPopWarning("");
    } else {
      popEls.countEl.textContent = info.loadedCount + " visible now";
      popEls.countEl.classList.remove("muted");
      setPopStatus("", "");
      setPopWarning("");
    }
    positionPopover();
  }

  function mountInlineButtonIfNeeded() {
    mountScheduled = false;
    resetStateIfNavigated();

    if (!isConversationPage()) {
      if (inlineHost && inlineHost.isConnected) inlineHost.remove();
      closePopover();
      return;
    }

    const anchor = findComposerAnchor();
    if (!anchor) return;

    const host = ensureInlineButtonHost();
    if (host.parentElement !== anchor.parent || host.nextElementSibling !== anchor.beforeNode) {
      anchor.parent.insertBefore(host, anchor.beforeNode);
    }
    syncInlineAndPopoverUi();
  }

  function scheduleMountCheck() {
    if (mountScheduled) return;
    mountScheduled = true;
    setTimeout(mountInlineButtonIfNeeded, 200);
  }

  function handleDocClickOutside(e) {
    if (!popoverOpen) return;
    const path = typeof e.composedPath === "function" ? e.composedPath() : [];
    if (
      (popoverHost && path.includes(popoverHost)) ||
      (inlineHost && path.includes(inlineHost))
    ) {
      return;
    }
    closePopover();
  }

  function handleKeyDown(e) {
    if (e.key === "Escape" && popoverOpen) {
      closePopover();
    }
  }

  uiListeners.add(syncInlineAndPopoverUi);
  document.addEventListener("click", handleDocClickOutside, true);
  document.addEventListener("keydown", handleKeyDown);
  window.addEventListener("resize", positionPopover);
  window.addEventListener("popstate", scheduleMountCheck);

  domObserver = new MutationObserver(() => {
    if (!isConversationPage()) {
      if (inlineHost && inlineHost.isConnected) {
        inlineHost.remove();
        closePopover();
      }
      return;
    }
    if (!inlineHost || !inlineHost.isConnected) {
      scheduleMountCheck();
    }
  });
  if (document.body) {
    domObserver.observe(document.body, { childList: true, subtree: true });
  }

  uiTicker = setInterval(() => {
    resetStateIfNavigated();
    if (isConversationPage() && (!inlineHost || !inlineHost.isConnected)) {
      mountInlineButtonIfNeeded();
    }
    if (exportState.running || popoverOpen) {
      syncInlineAndPopoverUi();
    }
  }, 500);

  mountInlineButtonIfNeeded();

  window.__chatgptExporterCleanup = () => {
    uiListeners.delete(syncInlineAndPopoverUi);
    document.removeEventListener("click", handleDocClickOutside, true);
    document.removeEventListener("keydown", handleKeyDown);
    window.removeEventListener("resize", positionPopover);
    window.removeEventListener("popstate", scheduleMountCheck);
    if (domObserver) domObserver.disconnect();
    if (uiTicker) clearInterval(uiTicker);
    if (inlineHost) inlineHost.remove();
    if (popoverHost) popoverHost.remove();
  };
})();
