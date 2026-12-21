# EdgeAI-KVM 目录与代码结构导读

这份文档专门用来帮助你快速吃透整个仓库的目录分工、核心文件和运行数据流，方便你在正式推送到 GitHub 前做到心中有数。

## 1. 一眼看懂顶层目录

```text
edgeai-kvm/
├── CMakeLists.txt           # C++ 构建总入口（定义 ipkvm-core / ipkvm-server / ipkvm-video 和 CTest）
├── LICENSE                  # 主项目开源协议（GPL-3.0）
├── README.md / README_zh.md # 英文主文档 / 中文文档
├── src/                     # 核心 C++ 源码（系统性能与稳定性的底座）
│   ├── common/              # 配置读取与文件工具（settings.json 校验）
│   ├── input/               # USB HID 协议打包与 /dev/hidg0~2 写入
│   ├── server/              # HTTP/WebSocket 控制台、认证、人机互斥仲裁、外部 display_hook
│   └── video/               # RK3588 V4L2 HDMI-RX 采集 + Rockchip MPP 硬编 + 截图读取
├── web/                     # 零构建纯原生前端（HTML/CSS/JS，WebRTC 画面 + 键鼠/触控板）
├── ai/                      # 面向 AI Agent 的上层能力（CLI、标尺/裁剪、RapidOCR、MCP 服务）
├── scripts/                 # 运维与硬件初始化脚本（USB Gadget、EDID、拉起服务、下载 MediaMTX）
├── config/                  # 配置模板与 EDID 文件（敏感密码 password.txt 已被 .gitignore 忽略）
├── kernel/hdmiin-audio/     # 可选的 RK3588 HDMI-IN 音频内核模块源码（单独 GPL-2.0）
├── systemd/                 # systemd 开机自启服务模板
├── examples/hooks/          # 可选的外部显示切换脚本示例（供物理屏/KVM 切换扩展）
├── tests/                   # C++ 与 Python 自动化测试
└── docs/                    # 架构、API 文档与本导读
```

## 2. 两条核心数据流

### 流 A：视频画面怎么从目标电脑到达浏览器和 AI？

1. **采集与硬编（`src/video/`）**：`ipkvm-video` 打开 `/dev/video0`（RK3588 HDMI-RX），用 `capture.cpp` 拿 DMA-BUF 帧，交给 `encoder.cpp` 调用 Rockchip MPP 硬编成 H.264/H.265。
2. **分发与低延迟播放（`scripts/ipkvm_runtime/publisher.py` + `MediaMTX`）**：硬编流通过本地 RTSP 推给 `MediaMTX`，浏览器通过 `web/video.js` 走 WebRTC（WHEP）低延迟拉流。
3. **按需截图给 AI（`src/video/snapshot.cpp` + `publisher.py`）**：平时不常驻抽帧以节省 CPU；当 `GET /api/snapshot` 被调用时，服务端更新 `/run/ipkvm/snapshot.demand`，`publisher.py` 按需从本地 RTSP 流抽关键帧写到 `/run/ipkvm/snapshot.jpg`（空闲 20 秒自动退出），全程不抢占 V4L2 设备并附带帧时间戳 `X-Frame-Time-Ms`。

### 流 B：鼠标键盘指令怎么从浏览器或 AI 到达目标电脑？

1. **硬件模拟（`scripts/gadget.py`）**：启动时通过 Linux USB ConfigFS 在 OTG 口虚拟出 3 个标准 HID 设备：
   - `/dev/hidg0`：USB 键盘
   - `/dev/hidg1`：相对鼠标（适合 BIOS、游戏、远程桌面相对移动）
   - `/dev/hidg2`：绝对鼠标（0..32767，AI 按像素精准点击的核心）
2. **控制仲裁（`src/server/routes.cpp`、`control.cpp`、`automation.cpp`）**：
   - 浏览器接管时连 `/ws`（WebSocket）；AI 控制时发 `POST /api/hid`（批量事件）。
   - `App::control_busy()` 保证同一时刻只有一方能写 HID，人机不会打架。
3. **AI 视觉闭环（`ai/`）**：
   - `ai/vision.py`：负责给截图画像素刻度网格、按坐标裁剪放大、跑本地 RapidOCR、以及在动作后画红色落点十字。
   - `ai/ipkvm_ai.py`：把像素坐标换算成 `0..32767` 绝对坐标、把按键名（如 `ctrl+c`）转成 HID Usage ID，带 Bearer Token 调 `ipkvm-server`。
   - `ai/mcp_server.py`：把上述能力封装成 `ipkvm_status` / `ipkvm_snapshot` / `ipkvm_ocr` / `ipkvm_input` 四个标准 MCP 工具。

## 3. 核心工程设计亮点

1. **安全认证与反代白名单内置**：`src/server/app.cpp` 和 `routes.cpp` 支持 `auth_mode`（默认 `"password"`）与 `allowed_origins`（适配 Tailscale / 反向代理），网页端采用密码登录 + Cookie + 防爆破限流，AI/CLI 端采用 `Authorization: Bearer` 认证。
2. **外部硬件 Hook 解耦**：物理显示器切换、目标机剪贴板同步等特定主机动作通过可选的 `settings.display_hook` / `settings.clipboard_hook` 接入；未配置时网页自动隐藏对应按钮，不污染通用体验。
3. **路径与配置解耦**：所有目录和配置均基于相对路径、环境变量与 `config/settings.json`，无硬编码内网地址或特定设备序列号。
4. **轻量仓库管理**：MediaMTX 二进制通过 `scripts/download-mediamtx.sh` 按需拉取；Linux 内核音频模块只保留 19 行 C 源码和 `Makefile` 放在 `kernel/hdmiin-audio/`。

## 4. 后续如果要加“USB 采集卡”应该动哪里？

你以后扩展 UVC/USB 采集卡时，整个控制层（`src/server/`、`src/input/`、`web/`、`ai/`）**几乎完全不用动**，只需要关注视频采集这一层：
- `src/video/capture.cpp`：增加 UVC 设备格式协商（如 MJPEG / YUYV），或
- `scripts/ipkvm_runtime/publisher.py`：针对通用采集卡直接调用 `ffmpeg` 推本地 RTSP 到 MediaMTX。
