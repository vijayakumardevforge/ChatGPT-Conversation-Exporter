# ChatGPT Conversation Exporter

A lightweight Chrome Extension (Manifest V3) built with vanilla HTML, CSS, and JavaScript to export your currently open ChatGPT conversation into a clean plain-text (`.txt`) file with one click.

## Features

- **One-click `.txt` export** from `https://chatgpt.com/c/*` and `https://chatgpt.com/share/*` pages.
- **Full-conversation DOM capture:** Automatically scrolls to load older history chunks and walks from top to bottom so virtualized messages and lazy-rendered code blocks are captured in chronological order, then restores your scroll position.
- **Readable formatting:** Preserves headings, paragraphs, nested lists, Markdown pipe tables, blockquotes, and fenced code blocks while ignoring navigation menus, sidebars, and action buttons.
- **Clean filenames:** Uses the conversation title with invalid filename characters removed.
- **100% local & read-only:** No backend servers, no external APIs, no network requests, no page reloads, and no access to cookies, passwords, or credentials.

## Project Structure

```text
chatgpt-exporter/
├── manifest.json   # Chrome Extension Manifest V3 configuration
├── popup.html      # Compact extension popup UI
├── popup.css       # Popup styling
├── popup.js        # Tab inspection, progress polling, TXT formatting, and download trigger
├── content.js      # Read-only DOM scroll collector and message parser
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
2. Click the **ChatGPT Conversation Exporter** icon in the Chrome toolbar (you can pin it from the puzzle-piece Extensions menu for quick access).
3. Verify the conversation title and visible message count in the popup.
4. Click **Export Chat as TXT**.
5. Keep the popup open for a few seconds while it loads older history (for long chats) and collects all messages.
6. Once finished, `<Conversation Title>.txt` will automatically download to your browser's Downloads folder.

### Output Format

```text
CHATGPT CONVERSATION EXPORT

Title: <Conversation Title>
Export Date: <Date and Time>

----------------------------------------

USER:
<Message content>

----------------------------------------

CHATGPT:
<Response content>

----------------------------------------
```

## Privacy & Limitations

- **Strictly read-only:** Never sends messages, edits chats, or modifies your ChatGPT account settings.
- **Zero data collection:** Everything runs locally inside your browser tab and downloads directly to disk.
- **Dynamic DOM note:** If ChatGPT stops loading older messages or leaves any off-screen code blocks unrendered in the DOM, the popup displays a warning and notes that only available DOM messages were exported.

## License

This project is licensed under the [MIT License](./LICENSE).
