#include "automation.hpp"
#include "app.hpp"
#include <chrono>
#include <cstdint>
#include <stdexcept>
#include <utility>

namespace ipkvm {
namespace {
std::int64_t now_epoch_ms() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
}
} // namespace

void App::record_ai_event(const input::Event& ev) {
    AiTraceEvent item;
    item.ts_ms = now_epoch_ms();
    if (ev.kind == input::EventKind::absolute_mouse) {
        const auto& r = ev.absolute;
        item.buttons = r[0];
        item.x = static_cast<int>(r[1]) | (static_cast<int>(r[2]) << 8);
        item.y = static_cast<int>(r[3]) | (static_cast<int>(r[4]) << 8);
        item.wheel = static_cast<int>(static_cast<std::int8_t>(r[5]));
        if (item.wheel != 0) item.kind = "wheel";
        else if (item.buttons & 2) item.kind = "rclick";
        else if (item.buttons & 4) item.kind = "mclick";
        else if (item.buttons & 1) item.kind = "click";
        else item.kind = "move";
    } else if (ev.kind == input::EventKind::key) {
        item.mods = ev.keyboard[0];
        item.key_usage = ev.keyboard[2];
        if (item.mods == 0 && item.key_usage == 0) return;
        item.kind = "key";
    } else if (ev.kind == input::EventKind::relative_mouse) {
        const auto& r = ev.relative;
        item.buttons = r[0];
        item.wheel = static_cast<int>(static_cast<std::int8_t>(r[3]));
        if (item.wheel != 0) item.kind = "wheel";
        else if (item.buttons & 2) item.kind = "rclick";
        else if (item.buttons & 4) item.kind = "mclick";
        else if (item.buttons & 1) item.kind = "click";
        else return;
    } else {
        return;
    }
    item.seq = ++ai_trace_seq;
    ai_trace.push_back(std::move(item));
    while (ai_trace.size() > 40) ai_trace.pop_front();
}

Json App::recent_ai_trace(std::int64_t window_ms) const {
    const auto cutoff = now_epoch_ms() - window_ms;
    Json arr = Json::array();
    for (const auto& item : ai_trace) {
        if (item.ts_ms < cutoff) continue;
        Json obj{
            {"seq", item.seq},
            {"ts", item.ts_ms},
            {"kind", item.kind}
        };
        if (item.x >= 0 && item.y >= 0) {
            obj["x"] = item.x;
            obj["y"] = item.y;
        }
        if (item.buttons) obj["buttons"] = item.buttons;
        if (item.wheel) obj["wheel"] = item.wheel;
        if (item.mods) obj["mods"] = item.mods;
        if (item.key_usage) obj["key"] = item.key_usage;
        arr.push_back(std::move(obj));
    }
    return arr;
}
Automation::Automation(net::any_io_executor executor, App& app, Batch events,
                       std::function<void(bool, std::string)> reply)
    : app_(app), timer_(executor), events_(std::move(events)), reply_(std::move(reply)) {}

Automation::Batch Automation::parse(const Json& events) {
    if (!events.is_array() || events.empty() || events.size() > 256)
        throw std::runtime_error("Need 1..256 events per batch");
    unsigned duration = 0;
    Batch result;
    result.reserve(events.size());
    for (const auto& event : events) {
        const auto parsed = input::parse_event(event);
        if (parsed.kind == input::EventKind::ping) throw std::runtime_error("Ping is not an action");
        if (event.contains("delay_ms") && (!event["delay_ms"].is_number_integer() ||
            event["delay_ms"] < 10 || event["delay_ms"] > 1000))
            throw std::runtime_error("delay_ms must be 10..1000");
        duration += event.value("delay_ms", 50U);
        result.push_back({parsed, event.value("delay_ms", 50U)});
    }
    if (duration > 10000) throw std::runtime_error("Batch exceeds 10 seconds");
    return result;
}

void Automation::run() {
    app_.automation_busy = true;
    app_.active_automation = shared_from_this();
    deadline_ = Clock::now() + std::chrono::seconds(12);
    try { app_.hid.release(); step(); }
    catch (const std::exception& error) { finish(false, error.what()); }
}

void Automation::cancel() {
    timer_.cancel();
    finish(false, "Cancelled by user");
}

void Automation::finish(bool ok, std::string message) {
    if (!reply_) return;
    if (!ok) try { app_.hid.release(); } catch (...) { message = "HID release failed"; }
    if (app_.active_automation.lock().get() == this) app_.active_automation.reset();
    app_.automation_busy = false;
    auto reply = std::move(reply_);
    reply(ok, std::move(message));
}

void Automation::step() {
    if (!app_.hid.ready()) { finish(false, "USB host disconnected"); return; }
    if (Clock::now() >= deadline_) { finish(false, "HID batch deadline exceeded"); return; }
    if (next_ == events_.size()) {
        if (!releasing_) { app_.hid.release(); releasing_ = true; }
        app_.hid.flush();
        if (!app_.hid.pending()) { finish(true, "completed"); return; }
        timer_.expires_after(std::chrono::milliseconds(10));
    } else {
        const auto& event = events_[next_++];
        app_.hid.event(event.event);
        app_.record_ai_event(event.event);
        timer_.expires_after(std::chrono::milliseconds(event.delay_ms));
    }
    timer_.async_wait([self = shared_from_this()](beast::error_code ec) {
        if (ec) { self->finish(false, "Action cancelled"); return; }
        try { self->step(); }
        catch (const std::exception& error) { self->finish(false, error.what()); }
    });
}
} // namespace ipkvm
