# ZARA AI — Personal AI Assistant, Multi-Agent Studio, Voice & Remote Workspace

ZARA is a full-stack TypeScript AI assistant (React 19 + Vite + Express + WebSockets + PWA) ready for:
- **PWA Web / Desktop / Mobile Install** (1-click install via Chrome, Edge, or iOS Safari with Service Worker + Web App Manifest)
- **Windows Desktop Software (`.exe` NSIS Installer & Portable `.exe`)** via Electron (`electron/main.cjs`, `electron-builder.json`)
- **Android Mobile App (`.apk`)** via Capacitor (`capacitor.config.ts`)
- **Automated GitHub Actions Software Builds** (`.github/workflows/build-software.yml`)

---

## Key Features

- **Multi-Brain AI & Automatic Failover**: Gemini (`GEMINI_API_KEY`), OpenAI-compatible / OpenRouter / Groq (`OPENAI_API_KEY`), OmniRoute (`OMNIROUTE_API_KEY`), FreeLLMAPI (`FREELLMAPI_API_KEY`), and Ollama (`OLLAMA_API_KEY`) with automatic multi-key rotation (`*_API_KEYS`).
- **ZARA Commander + Specialist Sub-Agents**:
  - **YouTube Agent**: AI Script/Story generation, Scene & Character design, Video + Voice generation, Thumbnail + SEO, YouTube Data API research, OAuth upload & scheduling.
  - **Social Media Manager Agent**: Connect social accounts (Facebook, Instagram, Threads, X/Twitter, LinkedIn, TikTok, Discord, Reddit) via OAuth 2.0 or token vault, generate captions/visuals, and schedule/publish posts with confirmation.
  - **Live Agent Conference**: Say *"সব এজেন্টকে কনফারেন্সে অ্যাড করো"* or open the **Conference** tab to meet all agents together with ZARA as Commander.
- **Bengali & English Voice**: Continuous VAD microphone input, Web Speech fallback, and natural voice TTS (`Zephyr` / `Kore`).
- **Remote Android Control & WhatsApp Cloud API**: Pair devices via 6-digit code/QR, live GPS/camera/notifications/TTS controls, and approval dialogs for sensitive actions.

---

## Build Installable Software via GitHub (Automatic `.exe` & `.apk`)

### 1. Push Code to GitHub
```bash
git init
git add .
git commit -m "Prepare ZARA AI software build"
git branch -M main
git remote add origin https://github.com/<YOUR_USERNAME>/<YOUR_REPO>.git
git push -u origin main
```

### 2. Download Built Software from GitHub Actions
Every push to `main` / `master` (or manual run in **Actions → Build ZARA AI Software → Run workflow**) automatically compiles and uploads:
- **`ZARA-AI-Windows-EXE`** — Windows x64 NSIS Installer (`Setup.exe`) & Portable `.exe`
- **`ZARA-AI-Android-APK`** — Installable Android `app-debug.apk`
- **`ZARA-AI-Server-Bundle`** — Production `dist/` + `dist-server/server.mjs`

### 3. Optional: Publish a Tagged GitHub Release
```bash
git tag v1.0.0
git push origin v1.0.0
```
Tagging `v*` automatically creates a GitHub Release with the `.exe` installers and `.apk` attached.

---

## Local Development & Manual Builds

### Prerequisites
- **Node.js 22+** (`node -v`) and **npm**

### Install & Configure
```bash
npm install --legacy-peer-deps
cp .env.example .env
```
Add API keys in `.env` OR configure them directly inside the app's **First-Run Setup / Settings → API Keys**. Never commit `.env` or `data/`.

### Run & Verify Locally
```bash
# Type-check TypeScript
npm run lint

# Build frontend (dist/) + bundled backend (dist-server/server.mjs)
npm run build:all

# Start development server on http://localhost:3000
npm run dev

# Or run the production server
npm start
# Or run the bundled production server
npm run start:bundle
```

### Manual Windows `.exe` Build (on a Windows PC)
```bash
npm install --no-save --legacy-peer-deps electron electron-builder
npm run build:all
npx electron-builder --win nsis portable --publish never --config electron-builder.json
```
Outputs appear in `release/`. Installed Windows apps store data safely under `%APPDATA%\ZARA AI\data`.

### Manual Android `.apk` Build
```bash
npm install --no-save --legacy-peer-deps @capacitor/core @capacitor/cli @capacitor/android
npm run build
npx cap add android
npx cap sync android
cd android && ./gradlew assembleDebug
```
When launching the Android APK, enter your hosted or LAN ZARA server URL (e.g. `https://your-zara-server.com`) on the Unlock screen so the app syncs API requests and WebSockets securely.

---

## PWA Install (Windows, macOS, Android, iOS)
Open your ZARA URL in Chrome, Edge, or Safari and click the **Install App** button in the top bar (or browser install icon).

## Security Notes
- Local desktop mode binds to `127.0.0.1` (no login required on host computer).
- Hosted / LAN mode (`HOST=0.0.0.0`) requires `REMOTE_ACCESS_SECRET` or claiming the first host passcode; unlock attempts are rate-limited.
- Secrets entered in **Settings → API Keys** are stored locally on the server in `data/secrets.json` (excluded from Git via `.gitignore`).
