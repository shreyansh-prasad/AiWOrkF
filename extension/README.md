# AI Brain — Autonomous Claude Bridge (Chrome Extension)

Zero-intervention Chrome Extension connecting **Claude Web Free** (Sonnet 3.5/4.5/5.5) with **Google Antigravity IDE** and **Obsidian** at **$0/month**.

---

## ⚡ How It Works (Fully Autonomous)

```
[Antigravity IDE]
       │
       ▼ (Creates consultation / task in SQLite)
[AI Brain Daemon (http://127.0.0.1:4100)]
       │
       ▼ (Polls every 3s / SSE)
[Chrome Extension Service Worker]
       │
       ▼ (Auto-opens background tab to claude.ai/new if needed)
[Claude.ai Web Chat (Content Script)]
       │ (Auto-injects prompt into editor & clicks Send)
       │ (Watches response stream until complete)
       │ (Scrapes response & checks for rate limits)
       ▼
[AI Brain Daemon]
       │
       ▼ (Updates status to READY_FOR_ANTIGRAVITY)
[Antigravity IDE] Executes Code
       │
       ▼ (Syncs Execution Report)
[Obsidian Vault] Permanent Memory
```

---

## 🚀 One-Time Setup (Takes 10 Seconds)

### Method A: One-Command Auto Launch (Recommended)

Run from terminal:
```powershell
cd C:\Projects\bk
npm run auto
```
Chrome will open automatically with the extension **pre-loaded and activated**.

---

### Method B: Add to Your Everyday Chrome Browser

If you want the extension running inside your normal Chrome window:

1. Open Chrome and navigate to: `chrome://extensions`
2. Enable **Developer mode** (toggle in the top-right corner).
3. Click **Load unpacked** (top-left).
4. Select the directory:
   ```
   C:\Projects\bk\extension
   ```
5. Done! The **AI Brain Bridge** icon will appear in your Chrome toolbar.

---

## 🛡️ Anti-Bot & Detection Immunity

* Runs inside genuine Google Chrome — `navigator.webdriver = false`.
* Natural human typing emulation into ProseMirror.
* Preserves your existing Google / Claude login sessions.
* Zero Cloudflare Turnstile CAPTCHA blocks.
* Automatically detects free tier rate limits ("free message limit reached") and triggers failover.
