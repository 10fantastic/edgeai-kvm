# 测试分层

| 命令 | 内容 | 对运行中的电脑的影响 |
|---|---|---|
| `bash scripts/check.sh unit` | 构建、纯 C++ 报文/截图测试、Python 模式与配置测试、可用时的 Node 输入逻辑测试 | 不启动服务，不发送真实按键 |
| `bash scripts/check.sh live` | 登录、静态资源、接口参数、控制互斥、截图新鲜度 | 需要服务与 USB 已连接，仅发送中性报告，短暂占用控制权 |
| `bash scripts/check.sh faults` | 编码器、封装器、媒体服务、监督器、控制服务异常恢复，以及截图解码暂停恢复 | 会短暂中断视频/控制；不要在操作过程中运行 |
| `bash scripts/check.sh native` | 连续采集、时间戳、FIFO 堵塞、异常后重开 | 暂停视频服务后使用 HDMI，结束后恢复 |

在线测试从 `config/settings.json` 读取地址和端口，不另存一套 IP。普通 CTest 只注册离线测试，故障注入没有混进默认测试。

`recovery.py usb` 仍可单独检查 USB 解绑/重绑，但它不包含在默认 faults 命令中，避免不必要地打断目标电脑的 USB 连接。

`native_video.py` 每次创建独立时间戳结果目录，不覆盖之前的实验记录。原始用户资料、EDID 和密码不属于测试输出。
