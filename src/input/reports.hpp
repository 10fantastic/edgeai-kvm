#pragma once
#include <nlohmann/json_fwd.hpp>
#include <array>
#include <cstdint>

namespace ipkvm::input {
using KeyboardReport = std::array<std::uint8_t, 8>;
using RelativeReport = std::array<std::uint8_t, 4>;
using AbsoluteReport = std::array<std::uint8_t, 6>;

enum class EventKind { release, ping, key, relative_mouse, absolute_mouse };
struct Event {
    EventKind kind = EventKind::release;
    KeyboardReport keyboard{};
    RelativeReport relative{};
    AbsoluteReport absolute{};
};

// Wire JSON -> validated reports. Pure function; never opens USB devices.
Event parse_event(const nlohmann::json& json);
}
