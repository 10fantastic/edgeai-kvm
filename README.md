<p align="center">
  <img src="docs/images/hero-banner.png" alt="EdgeAI-KVM — AI-First Hardware IP-KVM" width="100%">
</p>

<p align="center">
  <a href="https://github.com/10fantastic/edgeai-kvm/actions/workflows/ci.yml">
    <img src="https://github.com/10fantastic/edgeai-kvm/actions/workflows/ci.yml/badge.svg" alt="CI">
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-GPL--3.0-blue.svg" alt="License: GPL-3.0">
  </a>
  <img src="https://img.shields.io/badge/Platform-RK3588%20%7C%20Linux-0ea5e9.svg" alt="Platform: RK3588 | Linux">
  <img src="https://img.shields.io/badge/AI-MCP%20%7C%20RapidOCR%20%7C%20Vision-8b5cf6.svg" alt="AI: MCP | RapidOCR | Vision">
</p>

# EdgeAI-KVM

**AI-First Hardware IP-KVM** — Native RK3588 HDMI-RX hardware encoding (up to 2560×1440@60Hz H.264/H.265 WebRTC), USB OTG HID (keyboard + relative & absolute mouse), and a built-in AI Vision / Local OCR / MCP control stack.

**Codebase layout**: C++ core server (`src/`: capture, MPP encoding, WebRTC and HID control) + Python AI control layer (`ai/`: MCP server, RapidOCR, vision) + zero-build vanilla JS frontend (`web/`). GitHub's language bar reports the largest language by byte count, which is why it shows Python.

[中文文档 (README_zh.md)](README_zh.md) · [Architecture](docs/architecture.md) · [API Reference](docs/api.md)

## Preview

### WebRTC 2K60 Hardware Console
Zero-build native HTML/CSS/JS console with seamless absolute mouse, relative pointer lock, bidirectional clipboard sync (`Ctrl+C` / `Ctrl+V`), mobile virtual keyboard, and real-time WebRTC telemetry:

<p align="center">
  <img src="docs/images/web-console.png" alt="EdgeAI-KVM WebRTC 2K60 Console" width="96%">
</p>

### Built-in AI Visual Grounding & Local OCR
Rendered directly by `ai/vision.py` (RapidOCR PP-OCRv4 + Pillow): labeled native pixel coordinate grid, OCR bounding boxes, and post-click red target verification crosshair:

<p align="center">
  <img src="docs/images/ai-vision-grounding.jpg" alt="EdgeAI-KVM AI Vision Grounding, RapidOCR and Coordinate Grid" width="96%">
</p>

## Why EdgeAI-KVM?

Most IP-KVM projects focus purely on browser remote control, while most AI computer-use projects run software agents inside the target OS. **EdgeAI-KVM** combines both at the hardware layer—so an AI agent (or human operator) can see and control any physical computer without installing a single driver or agent on the target machine:

- **Native RK3588 Hardware Video Pipeline**: V4L2 HDMI-RX (`BGR3`/`NV12`/`NV24`, up to 2K60) → DMA-BUF → Rockchip MPP H.264/H.265 hardware encoder → MediaMTX WebRTC. On-demand snapshots reuse the local RTSP stream (auto-sleeping after 20s idle) without contesting V4L2.
- **Built for AI Visual Grounding**:
  - Labeled pixel coordinate ruler overlays (`grid=True`)
  - Native-resolution crop & zoom (`crop='x1,y1,x2,y2'` or normalized `0..1`)
  - Local Chinese+English OCR via RapidOCR PP-OCRv4 (with Tesseract fallback) returning exact native `(x, y)` coordinates and `click_text`
  - Post-action frame synchronization with red target crosshairs (`wait_frame=True, mark_target=True`)
- **Triple USB OTG HID**: Keyboard (`/dev/hidg0`), relative mouse (`/dev/hidg1`, for BIOS / fullscreen apps), and 0..32767 absolute mouse (`/dev/hidg2`, for exact AI pixel clicking).
- **Human + AI Safe Arbiter**: Single-writer control lock ensures a human taking over in the browser and an AI batch never collide; password/Bearer authentication and optional `allowed_origins` reverse-proxy allowlist built in.
- **Portable Core & Offline Tests**: `ipkvm-core` has zero hardware dependencies and builds/tests on any Linux host (`-DIPKVM_BUILD_VIDEO=OFF`).

## Architecture

```mermaid
flowchart LR
    Target["Target PC<br/>(HDMI OUT + USB)"]
    subgraph EdgeNode["EdgeAI-KVM Node (RK3588 / Linux)"]
        Video["ipkvm-video (C++)<br/>V4L2 HDMI-RX + MPP H.264/H.265"]
        Media["MediaMTX<br/>RTSP -> WebRTC (WHEP)"]
        Server["ipkvm-server (C++ / Boost.Beast)<br/>HTTP/WS + Auth + Control Arbiter"]
        HID["USB OTG ConfigFS HID<br/>hidg0 Kbd / hidg1 Rel / hidg2 Abs"]
        AI["AI Layer (Python)<br/>CLI · Vision/Grid · RapidOCR · MCP"]
    end
    Browser["Human Browser<br/>WebRTC + WebSocket"]
    Agent["AI Agent / MCP Client<br/>Claude · Gemini · Cursor · Codex"]

    Target -->|HDMI| Video --> Media -->|WebRTC| Browser
    Media -.->|On-Demand Snapshot| Server
    Browser -->|HTTP/WS| Server --> HID -->|USB| Target
    Agent -->|MCP / CLI| AI -->|Bearer HTTP| Server
```

## Quick Start

### 1. Build C++ Server & Video Capture

```bash
# Full build on RK3588 (requires librockchip_mpp, Boost, nlohmann-json)
cmake -B build
cmake --build build -j

# Or server-only build + offline unit tests on any Linux machine
bash scripts/check.sh unit
```

### 2. Download MediaMTX & Configure

```bash
./scripts/download-mediamtx.sh
cp config/settings.example.json config/settings.json
# Edit config/settings.json to set your board's LAN IP ("host")
echo "your-strong-password" > config/password.txt
```

> By default, `auth_mode` is `"password"`. Set `"auth_mode": "none"` only on an isolated, trusted LAN. When accessing via Tailscale or an HTTPS reverse proxy, add those origins to `"allowed_origins"` in `config/settings.json`.

### 3. Start Services

```bash
sudo bash scripts/ipkvm.sh start
sudo bash scripts/ipkvm.sh status
```

Open `http://<your-board-ip>:8081/` in a browser.

### 4. Use the AI CLI & MCP Server

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r ai/requirements.txt

# Local or remote CLI examples (set EDGEAI_KVM_URL & EDGEAI_KVM_PASSWORD from any machine)
python3 ai/ipkvm_ai.py status
python3 ai/ipkvm_ai.py snap --grid --out /tmp/screen.jpg
python3 ai/ipkvm_ai.py ocr --query "Settings"
python3 ai/ipkvm_ai.py click-text "Settings" --wait-frame
python3 ai/ipkvm_ai.py clipboard "Hello 中文" --paste --enter --wait-frame
python3 ai/ipkvm_ai.py clipboard --get

# Standalone stdio MCP server
python3 ai/mcp_server.py
```

Example MCP client config (Claude Desktop / Cursor / Codex) connecting remotely to your board without a local `settings.json`:

```json
{
  "mcpServers": {
    "edgeai-kvm": {
      "command": "python3",
      "args": ["/path/to/edgeai-kvm/ai/mcp_server.py"],
      "env": {
        "EDGEAI_KVM_URL": "http://<board-ip>:8081",
        "EDGEAI_KVM_PASSWORD": "your-strong-password"
      }
    }
  }
}
```

## Optional External Hooks

Host-specific integrations stay decoupled from the core server via optional absolute script paths in `config/settings.json` (leave empty `""` to disable and auto-hide their UI controls):

- **`display_hook`**: Query or switch physical monitor / KVM display routing (`GET/POST /api/display`). See [`examples/hooks/display-hook.example.sh`](examples/hooks/display-hook.example.sh).
- **`clipboard_hook`**: Bidirectional UTF-8 / CJK clipboard sync between browser / AI and the target host (`POST /api/clipboard` writes up to 64KB via `stdin`; `GET /api/clipboard` reads via `get` arg; supports automatic `Ctrl+C`/`Ctrl+V` sync while controlling). See [`examples/hooks/clipboard-hook.example.sh`](examples/hooks/clipboard-hook.example.sh).

## Hardware Support & Roadmap

- **Current primary target**: Rockchip RK3588 boards with built-in HDMI-RX + USB OTG peripheral port (e.g., Shimeta AIoT-3588A, LubanCat 5, Orange Pi 5 Plus, Rock 5B).
- **Planned**:
  - Generic UVC / USB HDMI capture card backend (MJPEG / YUYV) so EdgeAI-KVM runs on any Linux SBC or mini-PC
  - Built-in Streamable HTTP MCP transport with Bearer token auth
  - Native USB HID / virtual serial clipboard bridge without requiring SSH hooks

## License

- Main project: **GNU General Public License v3.0** (see [`LICENSE`](LICENSE)).
- Kernel audio helper module under `kernel/hdmiin-audio/`: **GNU General Public License v2.0** (see [`kernel/hdmiin-audio/LICENSE`](kernel/hdmiin-audio/LICENSE)).
- MediaMTX (downloaded separately by `scripts/download-mediamtx.sh`): MIT License.
