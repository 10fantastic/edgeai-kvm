#include "reports.hpp"
#include <nlohmann/json.hpp>
#include <stdexcept>
#include <string>

namespace ipkvm::input {
Event parse_event(const nlohmann::json& json) {
    const auto type = json.at("type").get<std::string>();
    const auto integer = [&](const char* name, int low, int high) {
        const auto& value = json.at(name);
        if (!value.is_number_integer() || value < low || value > high)
            throw std::runtime_error(std::string("Invalid integer: ") + name);
        return value.get<int>();
    };
    Event event;
    if (type == "release") return event;
    if (type == "ping") { event.kind = EventKind::ping; return event; }
    if (type == "key") {
        event.kind = EventKind::key;
        event.keyboard[0] = static_cast<std::uint8_t>(integer("mods", 0, 255));
        const auto& keys = json.at("keys");
        if (!keys.is_array() || keys.size() > 6) throw std::runtime_error("Invalid key list");
        for (std::size_t i = 0; i < keys.size(); ++i) {
            const auto& key = keys[i];
            if (!key.is_number_integer() || key < 4 || key > 101)
                throw std::runtime_error("Invalid key usage");
            event.keyboard[i+2] = key.get<std::uint8_t>();
        }
    } else if (type == "mouse") {
        event.kind = EventKind::relative_mouse;
        event.relative = {{static_cast<std::uint8_t>(integer("buttons",0,7)),
            static_cast<std::uint8_t>(integer("dx",-127,127)),
            static_cast<std::uint8_t>(integer("dy",-127,127)),
            static_cast<std::uint8_t>(integer("wheel",-127,127))}};
    } else if (type == "absolute") {
        event.kind = EventKind::absolute_mouse;
        const int x = integer("x",0,32767), y = integer("y",0,32767);
        event.absolute = {{static_cast<std::uint8_t>(integer("buttons",0,7)),
            static_cast<std::uint8_t>(x & 255), static_cast<std::uint8_t>(x >> 8),
            static_cast<std::uint8_t>(y & 255), static_cast<std::uint8_t>(y >> 8),
            static_cast<std::uint8_t>(integer("wheel",-127,127))}};
    } else throw std::runtime_error("Unknown event");
    return event;
}
}
