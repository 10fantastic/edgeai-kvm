<p align="center">
  <img src="docs/images/hero-banner.png" alt="EdgeAI-KVM — 面向 AI Agent 的硬件级 IP-KVM" width="100%">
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

**面向 AI Agent 与边缘计算节点的硬件级 IP-KVM** —— 当前主打 RK3588 原生 HDMI-RX 硬编链路（最高 2560×1440@60Hz H.264/H.265 WebRTC）、三路 USB OTG HID 键鼠模拟，以及内置的 AI 视觉标尺、本地 OCR 与 MCP 服务。

**代码构成**：C++ 核心服务端（`src/`：采集、MPP 硬编、WebRTC 与 HID 控制）+ Python AI 控制层（`ai/`：MCP 服务、RapidOCR、视觉标尺）+ 零构建原生 JS 前端（`web/`）。GitHub 语言栏按字节数显示最大语言，因此标示为 Python。

[English README](README.md) · [目录与代码结构导读](docs/STRUCTURE_GUIDE_ZH.md) · [架构文档](docs/architecture.md) · [API 文档](docs/api.md)

## 界面与 AI 视觉效果

### WebRTC 2K60 硬件控制台
零构建原生前端，支持绝对无缝鼠标、相对指针锁定、双向剪贴板互通（控制态直接 `Ctrl+C` / `Ctrl+V`）、移动端虚拟键盘与实时 WebRTC 遥测：

<p align="center">
  <img src="docs/images/web-console.png" alt="EdgeAI-KVM WebRTC 2K60 控制台" width="96%">
</p>

### 内置 AI 视觉标尺与离线 RapidOCR 精准定位
以下效果由仓库内 `ai/vision.py`（RapidOCR PP-OCRv4 + Pillow）直接渲染：原生像素坐标标尺网格 + 中英 OCR 识别框 + `click_text` 红色落点十字校验：

<p align="center">
  <img src="docs/images/ai-vision-grounding.jpg" alt="EdgeAI-KVM AI 视觉标尺、RapidOCR 与红色落点校验" width="96%">
</p>

## 核心特性

- **RK3588 原生硬件硬编链路**：V4L2 HDMI-RX（支持 `BGR3`/`NV12`/`NV24`，最高 2K60）→ DMA-BUF → Rockchip MPP H.264/H.265 硬编 → MediaMTX WebRTC 低延迟推流。截图按需复用本地 RTSP 流抽关键帧（空闲 20 秒自动休眠省 CPU），不抢占 V4L2 采集设备。
- **为 AI 视觉精准操控打磨的工具层**：
  - 带原生像素刻度的坐标网格叠加（`grid=True`）
  - 原生分辨率局部裁剪放大（`crop='x1,y1,x2,y2'` 或 `0..1` 归一化）
  - 本地离线中英 OCR（RapidOCR PP-OCRv4，自动降级 Tesseract），直接返回原生 `(x, y)` 中心坐标并支持 `click_text` 按字点击
  - 动作后帧同步与红色落点十字校验（`wait_frame=True, mark_target=True`）
- **三路 USB OTG HID 设备**：键盘（`/dev/hidg0`）、相对鼠标（`/dev/hidg1`，兼容 BIOS 与全屏程序）、绝对鼠标（`/dev/hidg2`，0..32767 精确映射屏幕坐标）。
- **人机互斥仲裁与安全认证**：网页人工接管与 AI 批量指令互斥，防止打架；默认启用密码 / Bearer Token 认证，并支持 `allowed_origins` 反代 / Tailscale 白名单。
- **干净的模块分层与离线单测**：核心库 `ipkvm-core` 零硬件依赖，可在任意普通 Linux 开发机上直接跑通 `bash scripts/check.sh unit`。

## 快速开始

### 1. 编译 C++ 服务端与视频采集程序

```bash
# 在 RK3588 上完整编译（依赖 librockchip_mpp、Boost、nlohmann-json）
cmake -B build
cmake --build build -j

# 或在任意 Linux 开发机上仅编译服务端并运行离线单元测试
bash scripts/check.sh unit
```

### 2. 下载 MediaMTX 并配置

```bash
./scripts/download-mediamtx.sh
cp config/settings.example.json config/settings.json
# 编辑 config/settings.json，将 host 改为板卡的局域网 IP
echo "your-strong-password" > config/password.txt
```

> 默认 `auth_mode` 为 `"password"`。如确需在隔离局域网免密访问，可显式改为 `"none"`。如通过 Tailscale 或 HTTPS 反向代理访问，可在 `config/settings.json` 中补充 `"allowed_origins": ["https://your-domain"]`。

### 3. 启动服务

```bash
sudo bash scripts/ipkvm.sh start
sudo bash scripts/ipkvm.sh status
```

浏览器打开 `http://<板卡IP>:8081/` 即可查看实时桌面并接管键鼠。

### 4. 使用 AI CLI 与 MCP 服务

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r ai/requirements.txt

# 命令行调用（在任意远程电脑上可通过 EDGEAI_KVM_URL 和 EDGEAI_KVM_PASSWORD 直连板卡）
python3 ai/ipkvm_ai.py status
python3 ai/ipkvm_ai.py snap --grid --out /tmp/screen.jpg
python3 ai/ipkvm_ai.py ocr --query "设置"
python3 ai/ipkvm_ai.py click-text "设置" --wait-frame
python3 ai/ipkvm_ai.py clipboard "你好世界" --paste --enter --wait-frame
python3 ai/ipkvm_ai.py clipboard --get

# 启动标准 stdio MCP 服务
python3 ai/mcp_server.py
```

MCP 客户端（Claude Desktop / Cursor / Codex 等）远程直连板卡示例（无需本地 `settings.json`）：

```json
{
  "mcpServers": {
    "edgeai-kvm": {
      "command": "python3",
      "args": ["/path/to/edgeai-kvm/ai/mcp_server.py"],
      "env": {
        "EDGEAI_KVM_URL": "http://<板卡IP>:8081",
        "EDGEAI_KVM_PASSWORD": "your-strong-password"
      }
    }
  }
}
```

## 可选外部 Hook

与具体目标主机强相关的扩展能力通过 `config/settings.json` 中的可选绝对路径脚本解耦（留空 `""` 时自动关闭并在网页端隐藏对应入口）：

- **`display_hook`**：查询或切换物理显示器 / KVM 输出模式（`GET/POST /api/display`），参考模板见 [`examples/hooks/display-hook.example.sh`](examples/hooks/display-hook.example.sh)。
- **`clipboard_hook`**：支持浏览器 / AI 与目标机剪贴板双向互通（`POST /api/clipboard` 经 `stdin` 写入，最大 64KB；`GET /api/clipboard` 以 `get` 参数读取；控制态下支持直接 `Ctrl+C` / `Ctrl+V` 自动同步），参考模板见 [`examples/hooks/clipboard-hook.example.sh`](examples/hooks/clipboard-hook.example.sh)。

## 硬件路线图

- **当前主打**：自带 HDMI-RX 与 USB OTG 从机口的 RK3588 板卡（如视美泰 AIoT-3588A、鲁班猫 5、香橙派 5 Plus、Rock 5B 等）。
- **后续计划**：
  - 扩展通用 USB/UVC HDMI 采集卡输入，不局限单一芯片平台
  - 内建独立的 Streamable HTTP + Bearer Token MCP 入口
  - 探索免 SSH Hook 的原生 USB/串口剪贴板与中文输入桥接

## 开源协议

- 主项目采用 **GNU GPL-3.0** 协议（见 [`LICENSE`](LICENSE)）。
- `kernel/hdmiin-audio/` 下的 Linux 内核音频辅助模块采用 **GNU GPL-2.0** 协议（见 [`kernel/hdmiin-audio/LICENSE`](kernel/hdmiin-audio/LICENSE)）。
- MediaMTX 由 `scripts/download-mediamtx.sh` 单独从官方 Release 下载，遵循其 MIT 协议。
