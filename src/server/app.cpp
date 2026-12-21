#include "app.hpp"

#include <array>
#include <cstdlib>
#include <fcntl.h>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <sstream>
#include <stdexcept>
#include <string_view>
#include <unistd.h>
#include <utility>

namespace ipkvm {
namespace {
std::string trim_whitespace(std::string s) {
    while (!s.empty() && (s.back() == '\r' || s.back() == '\n' || s.back() == ' ' || s.back() == '\t'))
        s.pop_back();
    std::size_t start = 0;
    while (start < s.size() && (s[start] == '\r' || s[start] == '\n' || s[start] == ' ' || s[start] == '\t'))
        ++start;
    return s.substr(start);
}

std::string extract_cookie(std::string_view header, std::string_view key) {
    std::size_t pos = 0;
    while (pos < header.size()) {
        while (pos < header.size() && (header[pos] == ' ' || header[pos] == ';')) ++pos;
        const auto end = header.find(';', pos);
        const auto part = header.substr(pos, end == std::string_view::npos ? std::string_view::npos : end - pos);
        const auto eq = part.find('=');
        if (eq != std::string_view::npos && part.substr(0, eq) == key) {
            return std::string(part.substr(eq + 1));
        }
        if (end == std::string_view::npos) break;
        pos = end + 1;
    }
    return {};
}
} // namespace

std::string random_token() {
    auto fd = ::open("/dev/urandom", O_RDONLY);
    std::array<unsigned char, 32> data{};
    auto n = ::read(fd, data.data(), data.size());
    ::close(fd);
    if (n != static_cast<ssize_t>(data.size())) throw std::runtime_error("random source failed");
    static constexpr char hex[] = "0123456789abcdef";
    std::string out;
    for (auto c : data) { out += hex[c >> 4]; out += hex[c & 15]; }
    return out;
}

bool constant_time_equal(const std::string& a, const std::string& b) {
    if (a.size() != b.size()) return false;
    unsigned char diff = 0;
    for (std::size_t i = 0; i < a.size(); ++i)
        diff |= static_cast<unsigned char>(a[i]) ^ static_cast<unsigned char>(b[i]);
    return diff == 0;
}

App::App(std::string r) : settings(Settings::load(r)),
    snapshots(settings.runtime_dir, settings.snapshot_max_age_ms), root(std::move(r)) {
    if (!auth_required()) {
        std::cerr << "[edgeai-kvm] WARNING: auth_mode=none (password authentication disabled)\n";
        return;
    }
    if (const char* env_pw = std::getenv("EDGEAI_KVM_PASSWORD"); env_pw && *env_pw) {
        password = trim_whitespace(env_pw);
    } else if (const auto pw_path = root + "/config/password.txt"; std::filesystem::exists(pw_path)) {
        password = trim_whitespace(read_file(pw_path));
    }
    if (password.empty()) {
        password = random_token().substr(0, 24);
        std::cerr << "[edgeai-kvm] No config/password.txt or EDGEAI_KVM_PASSWORD found. "
                  << "Generated ephemeral password for this session: " << password << '\n';
    }
}

bool App::authenticated(const http::request<http::string_body>& req) const {
    if (!auth_required()) return true;

    // 1. Browser session cookie issued by POST /api/login
    const auto cookie_it = req.find(http::field::cookie);
    if (cookie_it != req.end()) {
        const std::string_view cookie_val(cookie_it->value().data(), cookie_it->value().size());
        const auto token = extract_cookie(cookie_val, "ipkvm");
        if (!token.empty() && constant_time_equal(token, session)) return true;
    }

    // 2. Bearer token for CLI / MCP / automation clients
    const auto auth_it = req.find(http::field::authorization);
    if (auth_it != req.end()) {
        const std::string_view val(auth_it->value().data(), auth_it->value().size());
        constexpr std::string_view prefix = "Bearer ";
        if (val.size() > prefix.size() && val.substr(0, prefix.size()) == prefix) {
            const std::string supplied(val.substr(prefix.size()));
            if (constant_time_equal(supplied, password) || constant_time_equal(supplied, session))
                return true;
        }
    }
    return false;
}
} // namespace ipkvm
