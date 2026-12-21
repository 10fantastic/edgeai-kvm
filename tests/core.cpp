#include "common/settings.hpp"
#include "input/reports.hpp"
#include "video/snapshot.hpp"
#include <nlohmann/json.hpp>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <vector>
#include <cstdlib>
#include <unistd.h>

namespace fs = std::filesystem;
using Json = nlohmann::json;

void require(bool value, const char* message) {
    if (!value) throw std::runtime_error(message);
}

template<class Function> void rejects(Function function) {
    bool rejected = false;
    try { function(); } catch (const std::exception&) { rejected = true; }
    require(rejected, "Invalid input was accepted");
}

int main(int argc, char** argv) {
    try {
        require(argc == 2, "Need project root");
        using namespace ipkvm::input;
        const auto key = parse_event(Json{{"type","key"},{"mods",3},{"keys",{4,101}}});
        require(key.kind == EventKind::key && key.keyboard == KeyboardReport{{3,0,4,101,0,0,0,0}}, "Keyboard report bytes");
        const auto mouse = parse_event(Json{{"type","mouse"},{"buttons",7},{"dx",-127},{"dy",127},{"wheel",-1}});
        require(mouse.relative == RelativeReport{{7,129,127,255}}, "Relative mouse signed bytes");
        const auto absolute = parse_event(Json{{"type","absolute"},{"buttons",1},{"x",32767},{"y",256},{"wheel",-1}});
        require(absolute.absolute == AbsoluteReport{{1,255,127,0,1,255}}, "Absolute mouse byte order");
        for (const auto& bad : std::vector<Json>{
            Json{{"type","key"},{"mods",0},{"keys",{4.5}}},
            Json{{"type","key"},{"mods",256},{"keys",Json::array()}},
            Json{{"type","absolute"},{"buttons",0},{"x",-1},{"y",0},{"wheel",0}},
            Json{{"type","absolute"},{"buttons",0},{"x",1.5},{"y",0},{"wheel",0}},
            Json{{"type","absolute"},{"buttons",0},{"x",UINT64_MAX},{"y",0},{"wheel",0}},
            Json{{"type","unknown"}}}) rejects([&] { parse_event(bad); });

        const fs::path project_root(argv[1]);
        const fs::path live_cfg = project_root / "config/settings.json";
        const fs::path example_cfg = project_root / "config/settings.example.json";
        const fs::path source_cfg = fs::exists(live_cfg) ? live_cfg : example_cfg;
        require(fs::exists(source_cfg), "Need config/settings.json or config/settings.example.json");

        char name[] = "/tmp/ipkvm-unit-XXXXXX";
        require(::mkdtemp(name) != nullptr, "Temporary directory");
        struct Cleanup { fs::path path; ~Cleanup() { fs::remove_all(path); } } cleanup{name};
        const fs::path directory(name);
        fs::create_directory(directory/"config");

        Json deployment;
        std::ifstream(source_cfg) >> deployment;
        const auto save_settings = [&] { std::ofstream(directory/"config/settings.json") << deployment.dump(); };
        if (fs::exists(live_cfg)) {
            const auto settings = ipkvm::Settings::load(argv[1]);
            require(settings.origin().find(std::to_string(settings.control_port)) != std::string::npos, "Configured origin");
            require(settings.whep_url().find("/desktop/whep") != std::string::npos, "Configured WHEP URL");
        } else {
            save_settings();
            const auto settings = ipkvm::Settings::load(name);
            require(settings.origin().find(std::to_string(settings.control_port)) != std::string::npos, "Example origin");
            require(settings.whep_url().find("/desktop/whep") != std::string::npos, "Example WHEP URL");
        }

        deployment["host"] = "10.20.30.40";
        deployment["control_port"] = 18080;
        deployment["webrtc_port"] = 18889;
        save_settings();
        const auto custom = ipkvm::Settings::load(name);
        require(custom.origin() == "http://10.20.30.40:18080", "Nondefault origin");
        require(custom.whep_url() == "http://10.20.30.40:18889/desktop/whep", "Nondefault WHEP URL");
        deployment["control_port"] = true;
        save_settings();
        rejects([&] { ipkvm::Settings::load(name); });
        deployment["control_port"] = 8080;
        deployment["host"] = "example.com";
        save_settings();
        rejects([&] { ipkvm::Settings::load(name); });
        deployment["host"] = "10.20.30.40";
        deployment["display_hook"] = "relative/display.sh";
        save_settings();
        rejects([&] { ipkvm::Settings::load(name); });
        deployment["display_hook"] = "";
        deployment["clipboard_hook"] = "relative/clipboard.sh";
        save_settings();
        rejects([&] { ipkvm::Settings::load(name); });
        deployment["clipboard_hook"] = "";
        deployment["allowed_origins"] = Json::array({"https://kvm.example.com", "https://edge-node.example.org:8443"});
        save_settings();
        const auto with_origins = ipkvm::Settings::load(name);
        require(with_origins.origin_allowed(with_origins.origin()), "Primary origin allowed");
        require(with_origins.origin_allowed("https://kvm.example.com"), "Extra HTTPS origin allowed");
        require(with_origins.origin_allowed("https://edge-node.example.org:8443"), "Extra custom port origin allowed");
        require(!with_origins.origin_allowed("https://evil.example.com"), "Unknown origin rejected");
        deployment["allowed_origins"] = Json::array({"https://kvm.example.com/"});
        save_settings();
        rejects([&] { ipkvm::Settings::load(name); });
        deployment["allowed_origins"] = Json::array({"ftp://kvm.example.com"});
        save_settings();
        rejects([&] { ipkvm::Settings::load(name); });
        ipkvm::video::SnapshotStore store(name, 1000);
        require(store.mode().is_null(), "Missing mode must be explicit");
        rejects([&] { store.latest(); });
        const auto jpeg = directory/"snapshot.jpg";
        std::ofstream(jpeg, std::ios::binary).write("\xff\xd8\xff\xd9",4);
        require(store.latest().jpeg.size() == 4, "Fresh snapshot");
        fs::last_write_time(jpeg, fs::file_time_type::clock::now()-std::chrono::seconds(3));
        rejects([&] { store.latest(); });
        fs::last_write_time(jpeg, fs::file_time_type::clock::now()+std::chrono::seconds(30));
        rejects([&] { store.latest(); });
        std::ofstream(jpeg) << "invalid jpeg";
        rejects([&] { store.latest(); });
        std::cout << "PASS: pure HID reports, settings, missing/stale/future/corrupt snapshots\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
