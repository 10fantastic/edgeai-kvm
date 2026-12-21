#include "settings.hpp"
#include "files.hpp"
#include <arpa/inet.h>
#include <algorithm>
#include <cctype>
#include <filesystem>
#include <nlohmann/json.hpp>
#include <stdexcept>

namespace ipkvm {
namespace {
bool valid_origin(const std::string& value) {
    if (value.empty() || value.back() == '/') return false;
    const bool http = value.rfind("http://", 0) == 0 && value.size() > 7;
    const bool https = value.rfind("https://", 0) == 0 && value.size() > 8;
    if (!http && !https) return false;
    for (unsigned char ch : value) {
        if (std::isspace(ch) || ch < 0x21 || ch >= 0x7f) return false;
    }
    return true;
}
} // namespace

Settings Settings::load(const std::string& root) {
    const auto data = nlohmann::json::parse(read_file(root + "/config/settings.json"));
    const auto number = [&](const char* key, unsigned low, unsigned high) {
        const auto& value = data.at(key);
        if (!value.is_number_integer() || value < low || value > high)
            throw std::runtime_error(std::string("Invalid setting: ") + key);
        return value.get<unsigned>();
    };
    Settings result;
    result.host = data.at("host").get<std::string>();
    in_addr address{};
    if (::inet_pton(AF_INET, result.host.c_str(), &address) != 1)
        throw std::runtime_error("settings.host must be an IPv4 address");
    result.control_port = number("control_port", 1, 65535);
    result.webrtc_port = number("webrtc_port", 1, 65535);
    for (const auto key : {"webrtc_udp_port", "rtsp_port", "media_api_port"}) number(key, 1, 65535);
    number("snapshot_fps", 1, 10);
    result.snapshot_max_age_ms = number("snapshot_max_age_ms", 500, 30000);
    result.runtime_dir = data.at("runtime_dir").get<std::string>();
    if (!std::filesystem::path(result.runtime_dir).is_absolute())
        throw std::runtime_error("settings.runtime_dir must be absolute");
    if (!std::filesystem::path(data.at("video_device").get<std::string>()).is_absolute())
        throw std::runtime_error("settings.video_device must be absolute");
    if (data.contains("auth_mode")) {
        result.auth_mode = data.at("auth_mode").get<std::string>();
        if (result.auth_mode != "password" && result.auth_mode != "none")
            throw std::runtime_error("settings.auth_mode must be 'password' or 'none'");
    }
    if (data.contains("display_hook") && !data.at("display_hook").is_null()) {
        result.display_hook = data.at("display_hook").get<std::string>();
        if (!result.display_hook.empty() && !std::filesystem::path(result.display_hook).is_absolute())
            throw std::runtime_error("settings.display_hook must be empty or an absolute path");
    }
    if (data.contains("clipboard_hook") && !data.at("clipboard_hook").is_null()) {
        result.clipboard_hook = data.at("clipboard_hook").get<std::string>();
        if (!result.clipboard_hook.empty() && !std::filesystem::path(result.clipboard_hook).is_absolute())
            throw std::runtime_error("settings.clipboard_hook must be empty or an absolute path");
    }
    if (data.contains("allowed_origins") && !data.at("allowed_origins").is_null()) {
        const auto& origins = data.at("allowed_origins");
        if (!origins.is_array())
            throw std::runtime_error("settings.allowed_origins must be an array of origins");
        for (const auto& entry : origins) {
            if (!entry.is_string())
                throw std::runtime_error("settings.allowed_origins entries must be strings");
            const auto value = entry.get<std::string>();
            if (!valid_origin(value))
                throw std::runtime_error("Invalid allowed_origins entry: " + value);
            result.allowed_origins.push_back(value);
        }
    }
    return result;
}

std::string Settings::origin() const {
    return "http://" + host + ":" + std::to_string(control_port);
}

bool Settings::origin_allowed(std::string_view candidate) const {
    if (candidate == origin()) return true;
    return std::find(allowed_origins.begin(), allowed_origins.end(), candidate) != allowed_origins.end();
}

std::string Settings::whep_url() const {
    return "http://" + host + ":" + std::to_string(webrtc_port) + "/desktop/whep";
}
}
