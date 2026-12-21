# 接口约定

所有接口由控制服务提供，默认允许的 `Origin` 来自 `config/settings.json` 的 `host` 和 `control_port`；如需通过 Tailscale、HTTPS 反向代理或隧道访问，可在 `config/settings.json` 中配置可选的 `allowed_origins` 列表（例如 `["https://kvm.example.com"]`）。网页控制台、CLI 与 MCP 客户端共享同一套 HTTP/WebSocket 协议。

## 认证方式

由 `config/settings.json` 中的 `auth_mode` 控制：

- `"password"`（默认）：
  - 网页端通过 `POST /api/login` 获取 `HttpOnly; SameSite=Strict` 会话 Cookie（60 秒内连续 5 次失败返回 `429`）。
  - 脚本 / CLI / MCP 客户端可携带请求头 `Authorization: Bearer <password>`（密码来自 `config/password.txt` 或环境变量 `EDGEAI_KVM_PASSWORD`）。
- `"none"`：仅建议在隔离局域网使用，关闭接口鉴权，保留写操作的 `Origin` 校验。

## 端点一览

| 接口 | 认证 | 行为 |
|---|---|---|
| `GET /`、白名单静态资源 | 不要求 | 只提供固定白名单文件（`style.css`、`*.js`、PWA `manifest` 与图标），不拼接任意路径 |
| `GET /api/client-config` | 不要求 | 返回 `whepUrl`、`authRequired`、`authenticated`、`displayHookEnabled`、`clipboardEnabled` |
| `POST /api/login` | 密码正文、匹配 Origin | 校验密码并下发 `HttpOnly; SameSite=Strict` 会话 Cookie |
| `GET /api/status` | Cookie / Bearer | 返回控制占用（`controller`、`automationBusy`）、`usbReady`、`absoluteMouse`、当前视频模式（`video`）及近期 AI 操作轨迹（`aiTrace`） |
| `GET /api/snapshot` | Cookie / Bearer | 触发按需截图解码并返回完整原生分辨率 JPEG（冷启动最长等待约 3.8 秒），`X-Frame-Time-Ms` 为截图生成时间戳（ms） |
| `POST /api/hid` | Cookie / Bearer、匹配 Origin | 校验并执行一个有界 HID 动作批次 |
| `POST /api/automation/cancel` | Cookie / Bearer、匹配 Origin | 立即中止当前正在执行的 AI/自动化 HID 批次 |
| `GET / POST /api/video-settings` | Cookie / Bearer（写操作校验 Origin） | 读取或修改编码器 `codec`（`h264`/`h265`）与 `bitrate`（2/4/6/8/12 Mbps） |
| `POST /api/playback-report` | Cookie / Bearer、匹配 Origin | 网页上报播放器状态至 `<runtime_dir>/playback-report.json` |
| `GET / POST /api/display` | Cookie / Bearer（写操作校验 Origin） | 可选：调用 `settings.display_hook` 查询或切换物理显示器输出（`status`/`kvm`/`monitor`/`clone`/`extend`/`toggle`）；未配置返回 `404` |
| `GET / POST /api/clipboard` | Cookie / Bearer（`POST` 校验 Origin） | 可选：双向剪贴板互通。`GET` 调用 `clipboard_hook get` 读取目标机剪贴板；`POST` 接受 JSON `{"text": "..."}` 或纯文本（1..65536 字节）经 `stdin` 同步至目标机（内置 12 秒超时保护）；未配置返回 `404` |
| `GET /ws`（及 `GET /ws?takeover=1`）Upgrade | Cookie / Bearer、匹配 Origin | 网页持有控制权时发送逐条低延迟输入事件；`/ws` 在已有客户端占用时返回 `409`，手动接管使用 `/ws?takeover=1` 可优雅抢占其他浏览器窗口（旧连接收到关闭码 `4001`，不打断正在运行的 AI 自动化批次） |

## 输入事件格式

```json
{"type":"key","mods":1,"keys":[4]}
{"type":"mouse","buttons":0,"dx":10,"dy":-10,"wheel":0}
{"type":"absolute","buttons":0,"x":16384,"y":16384,"wheel":0}
{"type":"release"}
{"type":"ping"}
```

修饰键为标准 USB 键盘位图，最多同时 6 个键，usage `4..101`。相对位移和滚轮范围 `-127..127`，绝对坐标 `0..32767`，鼠标按钮左=`1`、右=`2`、中=`4`。协议数值必须是整数，不能用浮点数代替。

## HTTP 批次格式（`POST /api/hid`）

```json
{"events":[{"type":"absolute","buttons":0,"x":16384,"y":16384,"wheel":0,"delay_ms":50}]}
```

每批 `1..256` 个事件，单步间隔 `10..1000ms`（默认 `50ms`），总间隔不超过 10 秒。批次不接受 `ping`。所有事件在任何输入发出之前解析完毕，执行完自动释放按键并等待队列排空。网页已接管或另一批次正在执行时返回 `409`。

成功返回 `ok`、`message`、`completed_at_ms`。该时间表示 HID 报告已写入设备端点，不保证目标应用已经渲染完成；客户端应结合 `GET /api/snapshot` 的 `X-Frame-Time-Ms` 等待新帧确认。截图超过配置的新鲜度上限、不存在或损坏时返回 `503`。
