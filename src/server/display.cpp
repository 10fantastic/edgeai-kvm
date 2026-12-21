#include "display.hpp"

#include <chrono>
#include <cstring>
#include <fcntl.h>
#include <nlohmann/json.hpp>
#include <poll.h>
#include <signal.h>
#include <sys/wait.h>
#include <thread>
#include <unistd.h>
#include <utility>

namespace ipkvm {
namespace {

constexpr std::size_t kMaxOutputBytes = 16384;
constexpr int kTimeoutMs = 18000;

std::string trim_line(std::string s) {
    while (!s.empty() && (s.back() == '\r' || s.back() == '\n' || s.back() == ' ')) s.pop_back();
    std::size_t start = 0;
    while (start < s.size() && (s[start] == '\r' || s[start] == '\n' || s[start] == ' ')) ++start;
    return s.substr(start);
}

DisplayResult parse_display_output(int exit_code, bool timed_out, const std::string& output) {
    DisplayResult res;
    if (timed_out) {
        res.message = "Display hook timed out";
        return res;
    }
    const auto trimmed = trim_line(output);
    if (exit_code != 0) {
        const auto first = trim_line(trimmed.substr(0, trimmed.find('\n')));
        res.message = first.empty() ? "Display hook failed" : first;
        return res;
    }
    // Primary contract: hook prints a JSON object on stdout:
    // {"ok": true, "mode": "kvm"|"monitor"|"dual", "physicalOn": false, "kvmOn": true, "message": "..."}
    try {
        const auto data = nlohmann::json::parse(trimmed);
        if (data.is_object()) {
            res.ok = data.value("ok", true);
            res.mode = data.value("mode", std::string("unknown"));
            res.physical_on = data.value("physicalOn", false);
            res.kvm_on = data.value("kvmOn", false);
            res.message = data.value("message", std::string(res.ok ? "OK" : "Display hook reported error"));
            return res;
        }
    } catch (const nlohmann::json::exception&) {
        // Fallback: single-word mode ("kvm" | "monitor" | "dual")
    }
    if (trimmed == "kvm") {
        res.ok = true; res.kvm_on = true; res.physical_on = false;
        res.mode = "kvm"; res.message = "KVM output only (physical monitor off)";
    } else if (trimmed == "monitor") {
        res.ok = true; res.kvm_on = false; res.physical_on = true;
        res.mode = "monitor"; res.message = "Physical monitor active";
    } else if (trimmed == "dual") {
        res.ok = true; res.kvm_on = true; res.physical_on = true;
        res.mode = "dual"; res.message = "Dual display active";
    } else {
        res.ok = false;
        res.mode = "unknown";
        res.message = trimmed.empty() ? "Display hook returned empty output" : "Unrecognized display hook output";
    }
    return res;
}

DisplayResult execute_display_script(const std::string& script_path, const std::string& mode) {
    if (script_path.empty()) {
        DisplayResult res;
        res.message = "Display hook is not configured";
        return res;
    }
    if (::access(script_path.c_str(), X_OK) != 0) {
        DisplayResult res;
        res.message = "Display hook script not found or not executable";
        return res;
    }

    int pipefd[2]{-1, -1};
    if (::pipe(pipefd) != 0) {
        DisplayResult res;
        res.message = "Failed to create pipe";
        return res;
    }
    ::fcntl(pipefd[0], F_SETFD, FD_CLOEXEC);
    ::fcntl(pipefd[1], F_SETFD, FD_CLOEXEC);
    ::fcntl(pipefd[0], F_SETFL, O_NONBLOCK);

    const pid_t pid = ::fork();
    if (pid < 0) {
        ::close(pipefd[0]);
        ::close(pipefd[1]);
        DisplayResult res;
        res.message = "Failed to fork display hook";
        return res;
    }

    if (pid == 0) {
        ::dup2(pipefd[1], STDOUT_FILENO);
        ::dup2(pipefd[1], STDERR_FILENO);
        ::close(pipefd[0]);
        ::close(pipefd[1]);
        int devnull = ::open("/dev/null", O_RDONLY);
        if (devnull >= 0) {
            ::dup2(devnull, STDIN_FILENO);
            ::close(devnull);
        }
        char* const argv[] = {
            const_cast<char*>(script_path.c_str()),
            const_cast<char*>(mode.c_str()),
            nullptr
        };
        ::execv(script_path.c_str(), argv);
        ::_exit(127);
    }

    ::close(pipefd[1]);

    std::string output;
    bool timed_out = false;
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(kTimeoutMs);
    char buf[1024];

    for (;;) {
        const auto now = std::chrono::steady_clock::now();
        if (now >= deadline) {
            timed_out = true;
            ::kill(pid, SIGKILL);
            break;
        }
        const auto remaining_ms = static_cast<int>(
            std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now).count());
        struct pollfd pfd{};
        pfd.fd = pipefd[0];
        pfd.events = POLLIN | POLLHUP;
        const int pr = ::poll(&pfd, 1, remaining_ms > 0 ? remaining_ms : 1);
        if (pr < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (pr == 0) {
            timed_out = true;
            ::kill(pid, SIGKILL);
            break;
        }
        const ssize_t n = ::read(pipefd[0], buf, sizeof(buf));
        if (n > 0) {
            if (output.size() < kMaxOutputBytes) {
                const std::size_t take = std::min(static_cast<std::size_t>(n), kMaxOutputBytes - output.size());
                output.append(buf, take);
            }
        } else if (n == 0) {
            break;
        } else if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
            break;
        }
    }

    ::close(pipefd[0]);

    int status = 0;
    while (::waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
    int exit_code = -1;
    if (!timed_out && WIFEXITED(status)) {
        exit_code = WEXITSTATUS(status);
    }

    return parse_display_output(exit_code, timed_out, output);
}

} // namespace

bool is_valid_display_action(const std::string& mode) {
    return mode == "kvm" || mode == "monitor" || mode == "clone" ||
           mode == "extend" || mode == "toggle";
}

void run_display_command(net::any_io_executor executor,
                         std::string script_path,
                         std::string mode,
                         std::function<void(DisplayResult)> callback) {
    std::thread([executor = std::move(executor), script_path = std::move(script_path),
                 mode = std::move(mode), cb = std::move(callback)]() mutable {
        DisplayResult result = execute_display_script(script_path, mode);
        net::post(executor, [cb = std::move(cb), result = std::move(result)]() mutable {
            cb(std::move(result));
        });
    }).detach();
}

} // namespace ipkvm
