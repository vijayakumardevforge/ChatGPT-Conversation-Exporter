# ChatGPT Conversation Exporter

A lightweight Chrome Extension (Manifest V3) built with vanilla HTML, CSS, and JavaScript to export or copy your currently open ChatGPT conversation in `.txt`, `.md`, `.json`, or `.pdf` format with one click.

## Features

- **In-page Export button next to `Think`:** Shows an **Export** pill button directly inside ChatGPT's prompt bar (to the left of the **Think** button) that opens the same clean popup card inline.
- **Seamless background progress:** Closing either popup does not stop a running export — the inline button continues showing live progress, finishes automatically in the background, and reopening either popup picks up the live progress or completed result.
- **Multiple clean export formats:**
  - **Plain Text (`.txt`)**: Readable transcript with `USER:` / `CHATGPT:` sections.
  - **Markdown (`.md`)**: Headings, bullet lists, tables, blockquotes, and fenced code blocks preserved cleanly.
  - **JSON (`.json`)**: Structured metadata and ordered `{ role, content }` message array.
  - **PDF (`.pdf`)**: Opens a clean local printable view (`print.html`) and triggers Chrome's built-in **Save as PDF** dialog with zero external libraries.
- **One-click Copy:** Copy the formatted conversation directly to your clipboard (reuses the collected conversation in memory when switching formats or copying after export).
- **Fast full-conversation capture:** Automatically loads older history chunks and walks top-to-bottom using a skip-cache for already-parsed messages, larger viewport steps, and frame-based settling so long multi-month / 1-year chats finish much faster, then restores your scroll position.
- **Supports `/c/` and `/share/` pages** on `https://chatgpt.com/`.
- **100% local & read-only:** No backend servers, no external APIs, no third-party libraries, no network requests, no page reloads, and no access to cookies, passwords, or credentials.

## Project Structure

```text
chatgpt-exporter/
├── manifest.json   # Chrome Extension Manifest V3 configuration
├── background.js   # Service worker for background downloads and PDF print tabs
├── popup.html      # Compact extension popup UI
├── popup.css       # Popup styling
├── popup.js        # Tab inspection, progress polling, format builders, copy & download
├── content.js      # Fast read-only DOM scroll collector and message parser
├── print.html      # Printable PDF layout (native Save as PDF)
├── print.js        # CSP-safe renderer for print.html
├── README.md       # Documentation and usage instructions
└── LICENSE         # MIT License
```

## Installation (Developer Mode)

1. Clone or download this repository:
   ```bash
   git clone https://github.com/vijayakumardevforge/ChatGPT-Conversation-Exporter.git
   ```
2. Open `chrome://extensions` in Google Chrome.
3. Turn on **Developer mode** (top-right toggle).
4. Click **Load unpacked**.
5. Select the `ChatGPT-Conversation-Exporter` folder (containing `manifest.json`).

## How to Use

1. Open any ChatGPT conversation on `chatgpt.com` (`/c/...` or `/share/...`).
2. Click either the **Export** button inside ChatGPT's input bar (to the left of **Think**) or the **ChatGPT Conversation Exporter** icon in the Chrome toolbar.
3. Choose a format (`Plain Text (.txt)`, `Markdown (.md)`, `JSON (.json)`, or `PDF (Save as PDF)`).
4. Click **Export ...** to download (or open the Save as PDF dialog), or click **Copy** to copy the formatted chat to your clipboard.
5. You can close the popup while scanning — click the button or toolbar icon again anytime to see live progress or click **Stop**; exports complete automatically when done.

## Privacy & Limitations

- **Strictly read-only:** Never sends messages, edits chats, or modifies your ChatGPT account settings.
- **Zero data collection:** Everything runs locally inside your browser tab and downloads directly to disk.
- **Dynamic DOM note:** If ChatGPT stops loading older messages or leaves any off-screen code blocks unrendered in the DOM, the popup displays a warning and notes that only available DOM messages were exported.

## License

This project is licensed under the [MIT License](./LICENSE).
