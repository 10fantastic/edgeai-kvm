#include "hid.hpp"
#include <cerrno>
#include <fcntl.h>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>
#include <unistd.h>

namespace ipkvm::input {
namespace { constexpr std::size_t queue_limit = 128; }

bool Hid::send(int fd, const void* data, std::size_t size) {
    ssize_t count;
    do { count = ::write(fd, data, size); } while (count < 0 && errno == EINTR);
    if (count == static_cast<ssize_t>(size)) return true;
    if (count < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == ESHUTDOWN ||
                       errno == ENODEV || errno == EPIPE || errno == EIO)) return false;
    throw std::runtime_error("HID write failed");
}

Hid::Hid() { poll_usb(); }
Hid::~Hid() { close_devices(); }

void Hid::close_devices() {
    if (keyboard_ >= 0) ::close(keyboard_);
    if (mouse_ >= 0) ::close(mouse_);
    if (absolute_ >= 0) ::close(absolute_);
    keyboard_ = mouse_ = absolute_ = -1;
}

bool Hid::ready() const { return ready_; }
bool Hid::pending() const {
    return !pending_keys_.empty() || !pending_mouse_.empty() || !pending_absolute_.empty();
}

void Hid::poll_usb() {
    // Gadget creation is owned by gadget.py; query whichever UDC it bound.
    std::ifstream binding("/sys/kernel/config/usb_gadget/rockchip/UDC");
    std::string controller;
    binding >> controller;
    std::string value;
    if (!controller.empty() && controller.find('/') == std::string::npos && controller != "." && controller != "..") {
        std::ifstream state("/sys/class/udc/" + controller + "/state");
        state >> value;
    }
    bool configured = !controller.empty() && value == "configured";
    if (configured && (keyboard_ < 0 || mouse_ < 0 || absolute_ < 0)) {
        close_devices();
        keyboard_ = ::open("/dev/hidg0", O_RDWR | O_NONBLOCK | O_CLOEXEC);
        mouse_ = ::open("/dev/hidg1", O_RDWR | O_NONBLOCK | O_CLOEXEC);
        absolute_ = ::open("/dev/hidg2", O_RDWR | O_NONBLOCK | O_CLOEXEC);
        configured = keyboard_ >= 0 && mouse_ >= 0 && absolute_ >= 0;
    }
    if (!configured) close_devices();
    if (configured != ready_) {
        ready_ = configured;
        release();
        std::cout << "USB " << (ready_ ? "configured" : "disconnected; input cleared") << std::endl;
    }
}

void Hid::release() {
    pending_keys_.clear();
    pending_mouse_.clear();
    pending_absolute_.clear();
    pending_keys_.push_back({});
    pending_mouse_.push_back({});
    pending_absolute_.push_back(position_);
    active = false;
    flush();
}

void Hid::flush() {
    if (!ready_) return;
    std::array<unsigned char,64> leds{};
    for (int i = 0; i < 8 && ::read(keyboard_, leds.data(), leds.size()) > 0; ++i) {}
    while (!pending_keys_.empty() && send(keyboard_, pending_keys_.front().data(), 8)) pending_keys_.pop_front();
    while (!pending_mouse_.empty() && send(mouse_, pending_mouse_.front().data(), 4)) pending_mouse_.pop_front();
    while (!pending_absolute_.empty() && send(absolute_, pending_absolute_.front().data(), 6)) pending_absolute_.pop_front();
}

void Hid::event(const Event& event) {
    if (event.kind == EventKind::release) { release(); return; }
    if (event.kind == EventKind::ping) { last = std::chrono::steady_clock::now(); return; }
    if (!ready_) throw std::runtime_error("USB host not connected");
    switch (event.kind) {
    case EventKind::key:
        if (pending_keys_.size() >= queue_limit) { release(); throw std::runtime_error("Keyboard queue overflow"); }
        pending_keys_.push_back(event.keyboard);
        break;
    case EventKind::relative_mouse:
        if (pending_mouse_.size() >= queue_limit) { release(); throw std::runtime_error("Mouse queue overflow"); }
        pending_mouse_.push_back(event.relative);
        break;
    case EventKind::absolute_mouse:
        if (!pending_absolute_.empty() &&
            pending_absolute_.back()[0] == event.absolute[0] &&
            pending_absolute_.back()[5] == 0 &&
            event.absolute[5] == 0) {
            pending_absolute_.back() = event.absolute;
        } else {
            if (pending_absolute_.size() >= queue_limit) { release(); throw std::runtime_error("Absolute mouse queue overflow"); }
            pending_absolute_.push_back(event.absolute);
        }
        position_ = event.absolute;
        position_[0] = position_[5] = 0;
        break;
    default: break;
    }
    flush();
    last = std::chrono::steady_clock::now();
    active = true;
}
}
