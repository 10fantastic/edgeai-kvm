#pragma once

#include "network.hpp"
#include "input/hid.hpp"
#include "common/files.hpp"
#include "common/settings.hpp"
#include "video/snapshot.hpp"
#include <cstdint>
#include <deque>
#include <memory>
#include <string>

namespace ipkvm {
std::string random_token();
bool constant_time_equal(const std::string& a, const std::string& b);
class Control;
class Automation;

struct AiTraceEvent {
    std::uint64_t seq = 0;
    std::int64_t ts_ms = 0;
    std::string kind;
    int x = -1;
    int y = -1;
    int buttons = 0;
    int wheel = 0;
    int mods = 0;
    int key_usage = 0;
};

// Shared state, used only on the single Asio event thread.
struct App {
    Settings settings;
    input::Hid hid;
    video::SnapshotStore snapshots;
    std::string password, session = random_token(), root;
    std::weak_ptr<Control> controller;
    std::weak_ptr<Automation> active_automation;
    bool automation_busy = false;
    bool display_busy = false;
    unsigned login_failures = 0;
    Clock::time_point login_window = Clock::now();
    std::deque<AiTraceEvent> ai_trace;
    std::uint64_t ai_trace_seq = 0;

    explicit App(std::string r);
    bool auth_required() const { return settings.auth_mode != "none"; }
    bool authenticated(const http::request<http::string_body>& req) const;
    bool control_busy() const { return !controller.expired() || automation_busy; }
    void record_ai_event(const input::Event& ev);
    Json recent_ai_trace(std::int64_t window_ms = 12000) const;
};
} // namespace ipkvm
