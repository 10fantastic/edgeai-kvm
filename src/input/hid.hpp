#pragma once
#include "reports.hpp"
#include <chrono>
#include <cstddef>
#include <deque>

namespace ipkvm::input {
// Linux Gadget driver adapter. All calls run on the server's Asio thread.
class Hid {
    int keyboard_ = -1, mouse_ = -1, absolute_ = -1;
    bool ready_ = false;
    AbsoluteReport position_{};
    std::deque<KeyboardReport> pending_keys_;
    std::deque<RelativeReport> pending_mouse_;
    std::deque<AbsoluteReport> pending_absolute_;
    static bool send(int fd, const void* data, std::size_t size);
    void close_devices();
public:
    std::chrono::steady_clock::time_point last = std::chrono::steady_clock::now();
    bool active = false;
    Hid();
    ~Hid();
    Hid(const Hid&) = delete;
    Hid& operator=(const Hid&) = delete;
    bool ready() const;
    bool pending() const;
    void poll_usb();
    void release();
    void flush();
    void event(const Event& event);
};
}
