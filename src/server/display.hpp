#pragma once

#include "network.hpp"
#include <functional>
#include <string>

namespace ipkvm {

struct DisplayResult {
    bool ok = false;
    bool physical_on = false;
    bool kvm_on = false;
    std::string mode = "unknown"; // "kvm" | "monitor" | "dual" | "unknown"
    std::string message;
};

bool is_valid_display_action(const std::string& mode);

// Runs the configured external display_hook asynchronously off the Asio thread
// and posts the parsed result back to the provided executor.
void run_display_command(net::any_io_executor executor,
                         std::string script_path,
                         std::string mode,
                         std::function<void(DisplayResult)> callback);

} // namespace ipkvm
