# 架构与维护规则

项目采用两个 C++ 进程和一个 Python 视频发布器。当前规模下无需引入额外 Web 框架、消息总线或依赖注入框架；明确模块职责比增加框架更有用。

## 运行关系

```mermaid
flowchart LR
    HDMI[HDMI 输入] --> CAP[V4L2 Capture]
    CAP -->|DMA-BUF| ENC[MPP Encoder]
    ENC -->|H.264 FIFO| MUX[FFmpeg 封装]
    MUX --> MTX[MediaMTX]
    MTX --> WEB[浏览器 WebRTC]
    MTX --> JPG[FFmpeg 截图]
    JPG --> CACHE[运行目录的原子 JPEG]
    CACHE --> STORE[SnapshotStore]
    STORE --> HTTP[HTTP API]
    CLIENT[网页或脚本客户端] --> HTTP
    CLIENT --> WS[WebSocket]
    HTTP --> BATCH[Automation 批次执行]
    WS --> REPORTS[输入协议解析]
    REPORTS --> HID[USB HID 适配器]
    BATCH --> HID
    HID --> PC[被控电脑]
```

图中的进程调度、故障恢复、按需截图解码和 HDMI 模式变化检测由 Python 发布器负责。截图解码复用本地 RTSP 流，不第二次打开 HDMI 采集设备；平时不常驻解码，收到 `/api/snapshot` 请求时通过 `snapshot.demand` 按需拉起关键帧软解并在空闲 20 秒后自动停止以降低空闲 CPU 占用。

## 源码边界

| 目录或文件 | 负责 | 不承担的职责 |
|---|---|---|
| `src/common/settings.*` | 读取、校验部署配置，生成服务 URL | USB 操作、编码器能力判断 |
| `src/server/http.*` | HTTP 读取、响应、超时和对象生命周期 | 截图文件细节、HID 字节打包 |
| `src/server/routes.cpp` | URL 分发、认证入口、HTTP 状态与业务结果映射 | 直接调用 MPP、V4L2 或打开 USB |
| `src/server/app.*` | 单个 Asio 线程共享的认证、设备与控制占用状态 | 视频进程管理 |
| `src/server/control.*` | WebSocket 会话、逐消息解析、断线释放 | USB 报文格式定义 |
| `src/server/automation.*` | 整批动作预校验、定时执行、互斥、最终释放 | HTTP 或 JSON 到 USB 的重复校验实现 |
| `src/input/reports.*` | JSON 事件校验、生成有类型的 HID 报文 | 文件描述符、真实设备 I/O |
| `src/input/hid.*` | Gadget 状态、非阻塞队列、写入、按键释放 | JSON 解析、网页路由 |
| `src/video/capture.*` | V4L2 采集、DMA-BUF 生命周期 | RTSP 或 WebRTC |
| `src/video/encoder.*` | MPP 编码、输入与输出顺序 | 网络服务、服务重启 |
| `src/video/snapshot.*` | 原子截图读取、大小和新鲜度检查、模式元数据 | 视频解码、设备采集、HTTP 状态码 |
| `scripts/ipkvm_runtime/capture.py` | 输入模式解析与预检 | 服务启动和恢复 |
| `scripts/ipkvm_runtime/publisher.py` | 原生编码器、封装和截图进程的调度与恢复 | 网页认证、键鼠业务 |
| `scripts/ipkvm_runtime/settings.py` | Python 配置读取和媒体模板渲染 | 启动外部进程 |
| `scripts/*.sh`、`video-supervisor.py` | 稳定的命令入口 | 大段业务逻辑 |
| `scripts/gadget.py`、`edid.py` | USB 配置与 EDID 的硬件管理 | 普通网页请求处理 |
| `web/` | 页面显示、输入事件收集、WebRTC 连接 | 密码校验、设备状态权威判断 |

`ipkvm-core` 是不依赖 MPP 和真实 USB 的静态库，包含配置、报文协议和截图读取，离线测试直接链接它。`ipkvm-server` 与 `ipkvm-video` 仍是独立可执行程序。

## 关键约定

1. `settings.json` 是部署参数源。C++、Python 分别用各自的轻量读取器；两边都严格校验类型，测试覆盖非默认地址、端口和非法值。设备能力是另一类约束：修改最大分辨率或格式时，同时检查 C++ Capture 与 Python 模式预检。
2. HTTP、WebSocket 和定时器共享一个 Asio 线程。控制占用检查和赋值之间不跨线程；新增后台线程时必须重新检查这个前提。
3. 网页接管与自动操作批次互斥。批次先解析为有类型的步骤，再发给设备层，避免执行一半后才发现后续参数非法。
4. 失焦、断线、USB 断开和批次结束需要释放按键。设备写入允许暂时不可写，但队列和等待时间必须有上限。
5. 发布器以原子替换方式写截图。读取方在同一个文件描述符上检查时间戳和读取字节，避免跨两个版本混读。
6. 编码器持有 DMA-BUF 时，采集端不能提前复用原始帧。保持 Encoder 先于 Capture 销毁的顺序。
7. `config/` 存配置源；`/run/ipkvm/` 存生成的媒体配置、截图和当前模式；测试结果用带时间的独立实验目录。

## 常见修改位置

| 需求 | 主要修改位置 | 验证 |
|---|---|---|
| 改板卡 IP、服务端口 | `config/settings.json`；跨网段时检查媒体策略 | 离线设置测试、重启服务、网页和接口检查 |
| 增加 HTTP 接口 | `src/server/routes.cpp`；复杂业务单独建模块 | 在线认证、状态码和接口行为 |
| 增加键鼠事件 | `reports.*`、必要时 Gadget 描述符与 `hid.*` | 先报文字节测试，再 USB 实测 |
| 增加分辨率或像素格式 | Capture、Encoder、Python 模式预检 | 离线模式测试、原生硬件测试、恢复测试 |
| 改截图质量或采样频率 | 配置的采样频率；发布器中的 FFmpeg 参数 | 新鲜度、恢复、资源占用 |
| 改界面或手机输入 | `web/` | 输入逻辑测试、真实页面验证 |

## 有意保持的范围

这是单板卡、单活跃控制者的硬件 IP-KVM 项目：内置密码 / Bearer Token 认证、`allowed_origins` 反代白名单、`systemd` 自启模板以及独立 / 可嵌入的 Python MCP 工具层，有意不引入复杂多租户账号体系或公网中转服务。BIOS、复杂多显示器坐标映射和不同操作系统仍需各自验证。
