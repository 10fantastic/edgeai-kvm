# RK3588 HDMI-IN Audio Kernel Module (`ipkvm_hdmiin`)

This tiny out-of-tree Linux kernel module registers the existing `/hdmiin-sound` device-tree node as a platform device (`ipkvm-hdmiin`) so ALSA captures audio from the RK3588 HDMI-RX interface without modifying the boot device tree.

- **License**: GPL-2.0 (see `LICENSE` in this directory; required by the Linux kernel module interface).
- **Build** (requires matching kernel headers installed on the RK3588 board):

```bash
make -C /lib/modules/$(uname -r)/build M=$(pwd) modules
sudo insmod ipkvm_hdmiin.ko
```
