(() => {
  if (window.__chatgptExporterListener) {
    try {
      chrome.runtime.onMessage.removeListener(window.__chatgptExporterListener);
    } catch {
      // Ignore invalidated context from a previous extension reload.
    }
  }

  const EXTRACTOR_VERSION = 11;
  const CONVERSATION_PATH_RE = /^\/(c|share)\/[^/]+/;

  const exportState = {
    running: false,
    cancelRequested: false,
    phase: "idle",
    percent: 0,
    collectedCount: 0,
    historyStep: 0,
    startedAt: 0,
    result: null,
    error: ""
  };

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
    exportState.running = true;
    exportState.cancelRequested = false;
    exportState.phase = "starting";
    exportState.percent = 0;
    exportState.collectedCount = 0;
    exportState.historyStep = 0;
    exportState.startedAt = Date.now();
    exportState.result = null;
    exportState.error = "";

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
    } catch (err) {
      exportState.phase = "error";
      exportState.error =
        err && err.message ? err.message : "Unexpected error while reading the conversation.";
    } finally {
      exportState.running = false;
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

  window.__chatgptExporterListener = (request, _sender, sendResponse) => {
    try {
      if (!request || !request.action) return;

      if (request.action === "inspect") {
        sendResponse(inspectConversation());
      } else if (request.action === "startExport") {
        if (!exportState.running) {
          runFullConversationExport();
        }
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
          result: exportState.result,
          error: exportState.error
        });
      } else if (request.action === "export") {
        // Direct synchronous fallback for currently rendered DOM if ever called directly.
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
})();
