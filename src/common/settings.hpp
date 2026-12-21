#pragma once
#include <string>
#include <string_view>
#include <vector>

namespace ipkvm {
// Deployment settings only. Native encoder capabilities remain in src/video/.
struct Settings {
    std::string host;
    unsigned control_port{}, webrtc_port{};
    std::string runtime_dir;
    unsigned snapshot_max_age_ms{};
    std::string auth_mode = "password"; // "password" | "none"
    std::string display_hook;           // Optional executable path for physical display toggle
    std::string clipboard_hook;         // Optional executable path for target clipboard sync
    std::vector<std::string> allowed_origins; // Optional extra HTTP/HTTPS origins (e.g. Tailscale / reverse proxy)

    static Settings load(const std::string& root);
    std::string origin() const;
    bool origin_allowed(std::string_view candidate) const;
    std::string whep_url() const;
};
}
