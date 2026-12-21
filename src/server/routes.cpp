#include "http.hpp"
#include "app.hpp"
#include "automation.hpp"
#include "control.hpp"
#include "display.hpp"
#include <algorithm>
#include <cerrno>
#include <chrono>
#include <stdexcept>
#include <utility>
#include <fstream>
#include <filesystem>
#include <thread>
#include <poll.h>
#include <signal.h>
#include <unistd.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <fcntl.h>

namespace ipkvm {
namespace {
constexpr int kClipboardTimeoutMs = 12000;

void touch_snapshot_demand(const std::string& runtime_dir) {
    const std::string path = runtime_dir + "/snapshot.demand";
    const int fd = ::open(path.c_str(), O_WRONLY | O_CREAT | O_CLOEXEC, 0644);
    if (fd >= 0) {
        ::futimens(fd, nullptr);
        ::close(fd);
    }
}

void set_cloexec_nonblock(int fd) {
    ::fcntl(fd, F_SETFD, FD_CLOEXEC);
    ::fcntl(fd, F_SETFL, O_NONBLOCK);
}

bool run_clipboard_sync(const std::string& hook_path, const std::string& text, std::string& err_msg) {
    if (::access(hook_path.c_str(), X_OK) != 0) {
        err_msg = "Clipboard helper not found or not executable";
        return false;
    }
    int in_pipe[2]{-1, -1};
    int out_pipe[2]{-1, -1};
    if (::pipe(in_pipe) != 0 || ::pipe(out_pipe) != 0) {
        if (in_pipe[0] >= 0) { ::close(in_pipe[0]); ::close(in_pipe[1]); }
        if (out_pipe[0] >= 0) { ::close(out_pipe[0]); ::close(out_pipe[1]); }
        err_msg = "Failed to create pipes";
        return false;
    }
    ::fcntl(in_pipe[0], F_SETFD, FD_CLOEXEC);
    set_cloexec_nonblock(in_pipe[1]);
    set_cloexec_nonblock(out_pipe[0]);
    ::fcntl(out_pipe[1], F_SETFD, FD_CLOEXEC);

    const pid_t pid = ::fork();
    if (pid < 0) {
        ::close(in_pipe[0]); ::close(in_pipe[1]);
        ::close(out_pipe[0]); ::close(out_pipe[1]);
        err_msg = "Failed to fork clipboard helper";
        return false;
    }
    if (pid == 0) {
        ::dup2(in_pipe[0], STDIN_FILENO);
        ::dup2(out_pipe[1], STDOUT_FILENO);
        ::dup2(out_pipe[1], STDERR_FILENO);
        ::close(in_pipe[0]); ::close(in_pipe[1]);
        ::close(out_pipe[0]); ::close(out_pipe[1]);
        char* const argv[] = {const_cast<char*>(hook_path.c_str()), nullptr};
        ::execv(hook_path.c_str(), argv);
        ::_exit(127);
    }
    ::close(in_pipe[0]);
    ::close(out_pipe[1]);

    int in_fd = in_pipe[1];
    int out_fd = out_pipe[0];
    size_t written = 0;
    std::string output;
    bool timed_out = false;
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(kClipboardTimeoutMs);
    char buf[512];

    while (in_fd >= 0 || out_fd >= 0) {
        const auto now = std::chrono::steady_clock::now();
        if (now >= deadline) {
            timed_out = true;
            ::kill(pid, SIGKILL);
            break;
        }
        const int remaining_ms = static_cast<int>(
            std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now).count());
        struct pollfd pfds[2]{};
        nfds_t nfds = 0;
        int in_idx = -1, out_idx = -1;
        if (in_fd >= 0) {
            in_idx = static_cast<int>(nfds);
            pfds[nfds].fd = in_fd;
            pfds[nfds].events = POLLOUT;
            ++nfds;
        }
        if (out_fd >= 0) {
            out_idx = static_cast<int>(nfds);
            pfds[nfds].fd = out_fd;
            pfds[nfds].events = POLLIN | POLLHUP;
            ++nfds;
        }
        const int pr = ::poll(pfds, nfds, remaining_ms > 0 ? remaining_ms : 1);
        if (pr < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (pr == 0) {
            timed_out = true;
            ::kill(pid, SIGKILL);
            break;
        }
        if (in_idx >= 0 && (pfds[in_idx].revents & (POLLOUT | POLLERR | POLLHUP))) {
            const ssize_t n = ::write(in_fd, text.data() + written, text.size() - written);
            if (n > 0) {
                written += static_cast<size_t>(n);
                if (written >= text.size()) {
                    ::close(in_fd);
                    in_fd = -1;
                }
            } else if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) {
                // Retry on next poll
            } else {
                ::close(in_fd);
                in_fd = -1;
            }
        }
        if (out_idx >= 0 && (pfds[out_idx].revents & (POLLIN | POLLHUP | POLLERR))) {
            const ssize_t r = ::read(out_fd, buf, sizeof(buf));
            if (r > 0) {
                if (output.size() < 2048) {
                    const size_t take = std::min(static_cast<size_t>(r), 2048 - output.size());
                    output.append(buf, take);
                }
            } else if (r == 0 || (r < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR)) {
                ::close(out_fd);
                out_fd = -1;
            }
        }
    }
    if (in_fd >= 0) ::close(in_fd);
    if (out_fd >= 0) ::close(out_fd);

    int status = 0;
    while (::waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
    if (timed_out) {
        err_msg = "Clipboard helper timed out";
        return false;
    }
    if (WIFEXITED(status) && WEXITSTATUS(status) == 0) {
        return true;
    }
    err_msg = output.empty() ? "Clipboard helper failed" : output;
    return false;
}

bool run_clipboard_read(const std::string& hook_path, std::string& text_out, std::string& err_msg) {
    if (::access(hook_path.c_str(), X_OK) != 0) {
        err_msg = "Clipboard helper not found or not executable";
        return false;
    }
    int out_pipe[2]{-1, -1};
    int err_pipe[2]{-1, -1};
    if (::pipe(out_pipe) != 0 || ::pipe(err_pipe) != 0) {
        if (out_pipe[0] >= 0) { ::close(out_pipe[0]); ::close(out_pipe[1]); }
        if (err_pipe[0] >= 0) { ::close(err_pipe[0]); ::close(err_pipe[1]); }
        err_msg = "Failed to create pipes";
        return false;
    }
    set_cloexec_nonblock(out_pipe[0]);
    ::fcntl(out_pipe[1], F_SETFD, FD_CLOEXEC);
    set_cloexec_nonblock(err_pipe[0]);
    ::fcntl(err_pipe[1], F_SETFD, FD_CLOEXEC);

    const pid_t pid = ::fork();
    if (pid < 0) {
        ::close(out_pipe[0]); ::close(out_pipe[1]);
        ::close(err_pipe[0]); ::close(err_pipe[1]);
        err_msg = "Failed to fork clipboard helper";
        return false;
    }
    if (pid == 0) {
        const int devnull = ::open("/dev/null", O_RDONLY);
        if (devnull >= 0) { ::dup2(devnull, STDIN_FILENO); ::close(devnull); }
        ::dup2(out_pipe[1], STDOUT_FILENO);
        ::dup2(err_pipe[1], STDERR_FILENO);
        ::close(out_pipe[0]); ::close(out_pipe[1]);
        ::close(err_pipe[0]); ::close(err_pipe[1]);
        char arg_get[] = "get";
        char* const argv[] = {const_cast<char*>(hook_path.c_str()), arg_get, nullptr};
        ::execv(hook_path.c_str(), argv);
        ::_exit(127);
    }
    ::close(out_pipe[1]);
    ::close(err_pipe[1]);

    int out_fd = out_pipe[0];
    int err_fd = err_pipe[0];
    text_out.clear();
    std::string err_out;
    bool timed_out = false;
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(kClipboardTimeoutMs);
    char buf[1024];

    while (out_fd >= 0 || err_fd >= 0) {
        const auto now = std::chrono::steady_clock::now();
        if (now >= deadline) {
            timed_out = true;
            ::kill(pid, SIGKILL);
            break;
        }
        const int remaining_ms = static_cast<int>(
            std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now).count());
        struct pollfd pfds[2]{};
        nfds_t nfds = 0;
        int out_idx = -1, err_idx = -1;
        if (out_fd >= 0) {
            out_idx = static_cast<int>(nfds);
            pfds[nfds].fd = out_fd;
            pfds[nfds].events = POLLIN | POLLHUP;
            ++nfds;
        }
        if (err_fd >= 0) {
            err_idx = static_cast<int>(nfds);
            pfds[nfds].fd = err_fd;
            pfds[nfds].events = POLLIN | POLLHUP;
            ++nfds;
        }
        const int pr = ::poll(pfds, nfds, remaining_ms > 0 ? remaining_ms : 1);
        if (pr < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (pr == 0) {
            timed_out = true;
            ::kill(pid, SIGKILL);
            break;
        }
        if (out_idx >= 0 && (pfds[out_idx].revents & (POLLIN | POLLHUP | POLLERR))) {
            const ssize_t r = ::read(out_fd, buf, sizeof(buf));
            if (r > 0) {
                if (text_out.size() < 65536) {
                    const size_t take = std::min(static_cast<size_t>(r), 65536 - text_out.size());
                    text_out.append(buf, take);
                }
            } else if (r == 0 || (r < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR)) {
                ::close(out_fd);
                out_fd = -1;
            }
        }
        if (err_idx >= 0 && (pfds[err_idx].revents & (POLLIN | POLLHUP | POLLERR))) {
            const ssize_t r = ::read(err_fd, buf, sizeof(buf));
            if (r > 0) {
                if (err_out.size() < 2048) {
                    const size_t take = std::min(static_cast<size_t>(r), 2048 - err_out.size());
                    err_out.append(buf, take);
                }
            } else if (r == 0 || (r < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR)) {
                ::close(err_fd);
                err_fd = -1;
            }
        }
    }
    if (out_fd >= 0) ::close(out_fd);
    if (err_fd >= 0) ::close(err_fd);

    int status = 0;
    while (::waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
    if (timed_out) {
        err_msg = "Clipboard read helper timed out";
        return false;
    }
    if (WIFEXITED(status) && WEXITSTATUS(status) == 0) {
        return true;
    }
    err_msg = err_out.empty() ? "Clipboard read helper failed" : err_out;
    return false;
}
} // namespace
void Http::route() {
    auto request = parser_.release();
    const auto target = request.target();
    const auto origin_ok = [&](beast::string_view v) { return app_.settings.origin_allowed(std::string_view(v.data(), v.size())); };

    if (request.method() == http::verb::post && target == "/api/login") {
        if (!origin_ok(request[http::field::origin])) {
            respond(http::status::forbidden, "Origin rejected");
            return;
        }
        if (app_.auth_required()) {
            const auto now = Clock::now();
            if (now - app_.login_window > std::chrono::seconds(60)) {
                app_.login_window = now;
                app_.login_failures = 0;
            }
            if (app_.login_failures >= 5) {
                respond(http::status::too_many_requests, "Too many failed login attempts");
                return;
            }
            std::string supplied;
            try {
                const auto body = Json::parse(request.body());
                supplied = body.at("password").get<std::string>();
            } catch (const std::exception&) {
                respond(http::status::bad_request, "Missing password");
                return;
            }
            if (!constant_time_equal(supplied, app_.password)) {
                ++app_.login_failures;
                respond(http::status::unauthorized, "Invalid password");
                return;
            }
            app_.login_failures = 0;
        }
        respond(http::status::ok, "OK", "text/plain", true);
        return;
    }

    if (request.method() == http::verb::get && target == "/") {
        respond(http::status::ok, read_file(app_.root+"/web/index.html"), "text/html; charset=utf-8");
        return;
    }
    // These are the only public file paths. Never resolve arbitrary URL paths.
    if (request.method() == http::verb::get &&
        (target == "/style.css" || target == "/common.js" ||
         target == "/video.js" || target == "/input.js" ||
         target == "/manifest.webmanifest" || target == "/icon.svg" ||
         target == "/icon-192.png" || target == "/icon-512.png")) {
        const auto path = std::string(target);
        const char* mime = "application/octet-stream";
        if (path == "/style.css") mime = "text/css; charset=utf-8";
        else if (path == "/manifest.webmanifest") mime = "application/manifest+json; charset=utf-8";
        else if (path == "/icon.svg") mime = "image/svg+xml";
        else if (path == "/icon-192.png" || path == "/icon-512.png") mime = "image/png";
        else mime = "text/javascript; charset=utf-8";
        respond(http::status::ok, read_file(app_.root+"/web"+path), mime);
        return;
    }
    if (request.method() == http::verb::get && target == "/api/client-config") {
        Json cfg{
            {"whepUrl", app_.settings.whep_url()},
            {"authRequired", app_.auth_required()},
            {"authenticated", app_.authenticated(request)},
            {"displayHookEnabled", !app_.settings.display_hook.empty()},
            {"clipboardEnabled", !app_.settings.clipboard_hook.empty() && std::filesystem::exists(app_.settings.clipboard_hook)}
        };
        respond(http::status::ok, cfg.dump(), "application/json");
        return;
    }

    if (!app_.authenticated(request)) {
        respond(http::status::unauthorized, "Login required");
        return;
    }

    if (target == "/api/playback-report" && request.method() == http::verb::post) {
        if (!origin_ok(request[http::field::origin])) {
            respond(http::status::forbidden, "Origin rejected"); return;
        }
        if (request.body().size() > 8192) {
            respond(http::status::bad_request, "Report too large"); return;
        }
        try {
            const auto report = Json::parse(request.body());
            if (!report.is_object()) throw std::runtime_error("Invalid report");
            std::ofstream out(app_.settings.runtime_dir + "/playback-report.json");
            out.exceptions(std::ios::badbit | std::ios::failbit);
            out << report.dump(); out.close();
            respond(http::status::ok, "OK");
        } catch (const std::exception&) {
            respond(http::status::bad_request, "Cannot save report");
        }
        return;
    }
    if (target == "/api/video-settings" &&
        (request.method() == http::verb::get || request.method() == http::verb::post)) {
        const auto path = app_.root + "/config/video.json";
        try {
            Json config{{"codec", "h264"}, {"bitrate", 8000000}};
            if (std::filesystem::exists(path)) config = Json::parse(read_file(path));
            if (request.method() == http::verb::post) {
                if (!origin_ok(request[http::field::origin])) {
                    respond(http::status::forbidden, "Origin rejected"); return;
                }
                const auto input = Json::parse(request.body());
                const auto codec = input.at("codec").get<std::string>();
                const auto& rate = input.at("bitrate");
                if ((codec != "h264" && codec != "h265") || !rate.is_number_integer() ||
                    (rate != 2000000 && rate != 4000000 && rate != 6000000 && rate != 8000000 && rate != 12000000)) {
                    respond(http::status::bad_request, "Invalid codec or bitrate"); return;
                }
                // Rollback only the request that this browser initiated.
                if (input.contains("expected") && input.at("expected") != config) {
                    respond(http::status::conflict, "Settings changed by another viewer"); return;
                }
                config = Json{{"codec",codec},{"bitrate",rate}};
                std::ofstream out(path + ".tmp");
                out.exceptions(std::ios::badbit | std::ios::failbit);
                out << config.dump(); out.close();
                std::filesystem::rename(path + ".tmp", path);
            }
            respond(http::status::ok, config.dump(), "application/json");
        } catch (const Json::exception&) {
            respond(http::status::bad_request, "Invalid video settings");
        } catch (const std::exception&) {
            respond(http::status::internal_server_error, "Cannot access video settings");
        }
        return;
    }
    if (request.method() == http::verb::get && target == "/api/status") {
        Json status{
            {"controller", app_.control_busy()},
            {"automationBusy", app_.automation_busy},
            {"usbReady", app_.hid.ready()},
            {"absoluteMouse", true},
            {"video", app_.snapshots.mode()},
            {"aiTrace", app_.recent_ai_trace()}
        };
        respond(http::status::ok, status.dump(), "application/json");
        return;
    }
    if (request.method() == http::verb::post && target == "/api/automation/cancel") {
        if (!origin_ok(request[http::field::origin])) {
            respond(http::status::forbidden, "Origin rejected");
            return;
        }
        bool cancelled = false;
        if (auto active = app_.active_automation.lock()) {
            active->cancel();
            cancelled = true;
        }
        respond(http::status::ok, Json{{"ok", true}, {"cancelled", cancelled}}.dump(), "application/json");
        return;
    }
    if (target == "/api/display" &&
        (request.method() == http::verb::get || request.method() == http::verb::post)) {
        if (app_.settings.display_hook.empty()) {
            respond(http::status::not_found,
                Json{{"ok", false}, {"enabled", false}, {"message", "Display hook not configured"}}.dump(),
                "application/json");
            return;
        }
        std::string mode = "status";
        if (request.method() == http::verb::post) {
            if (!origin_ok(request[http::field::origin])) {
                respond(http::status::forbidden, "Origin rejected");
                return;
            }
            try {
                const auto input = Json::parse(request.body());
                mode = input.at("mode").get<std::string>();
            } catch (const std::exception&) {
                respond(http::status::bad_request, "Invalid display request");
                return;
            }
            if (!is_valid_display_action(mode)) {
                respond(http::status::bad_request, "Invalid display mode");
                return;
            }
        }
        if (app_.display_busy) {
            respond(http::status::conflict,
                Json{{"ok", false}, {"busy", true}, {"message", "Display switch in progress"}}.dump(),
                "application/json");
            return;
        }
        app_.display_busy = true;
        stream_.expires_after(std::chrono::seconds(22));
        run_display_command(stream_.get_executor(), app_.settings.display_hook, std::move(mode),
            [self = shared_from_this()](DisplayResult res) {
                self->app_.display_busy = false;
                Json payload{
                    {"ok", res.ok},
                    {"enabled", true},
                    {"mode", res.mode},
                    {"physicalOn", res.physical_on},
                    {"kvmOn", res.kvm_on},
                    {"message", res.message}
                };
                self->respond(res.ok ? http::status::ok : http::status::service_unavailable,
                    payload.dump(), "application/json");
            });
        return;
    }
    if (request.method() == http::verb::get && target == "/api/clipboard") {
        const auto& hook_path = app_.settings.clipboard_hook;
        if (hook_path.empty() || !std::filesystem::exists(hook_path)) {
            respond(http::status::not_found,
                Json{{"ok", false}, {"message", "Clipboard sync hook not configured"}, {"error", "Clipboard sync hook not configured"}}.dump(),
                "application/json");
            return;
        }
        stream_.expires_after(std::chrono::seconds(20));
        auto exec = stream_.get_executor();
        std::thread([self = shared_from_this(), exec, hook_path]() mutable {
            std::string text, err;
            const bool ok = run_clipboard_read(hook_path, text, err);
            net::post(exec, [self, ok, text = std::move(text), err = std::move(err)]() {
                Json payload{{"ok", ok}};
                if (ok) {
                    payload["text"] = text;
                    payload["bytes"] = text.size();
                } else {
                    payload["message"] = err;
                    payload["error"] = err;
                }
                self->respond(ok ? http::status::ok : http::status::service_unavailable,
                    payload.dump(), "application/json");
            });
        }).detach();
        return;
    }
    if (request.method() == http::verb::post && target == "/api/clipboard") {
        if (!origin_ok(request[http::field::origin])) {
            respond(http::status::forbidden, "Origin rejected");
            return;
        }
        const auto& hook_path = app_.settings.clipboard_hook;
        if (hook_path.empty() || !std::filesystem::exists(hook_path)) {
            respond(http::status::not_found,
                Json{{"ok", false}, {"message", "Clipboard sync hook not configured"}, {"error", "Clipboard sync hook not configured"}}.dump(),
                "application/json");
            return;
        }
        std::string text;
        const auto ct = request[http::field::content_type];
        const bool is_json = ct.find("application/json") != beast::string_view::npos;
        if (is_json) {
            try {
                const auto input = Json::parse(request.body());
                text = input.at("text").get<std::string>();
            } catch (const std::exception&) {
                respond(http::status::bad_request, Json{{"ok", false}, {"message", "Invalid clipboard text"}, {"error", "Invalid clipboard text"}}.dump(), "application/json");
                return;
            }
        } else {
            text = request.body();
            if (!text.empty() && text.front() == '{') {
                try {
                    const auto input = Json::parse(text);
                    if (input.is_object() && input.contains("text") && input["text"].is_string()) {
                        text = input["text"].get<std::string>();
                    }
                } catch (const std::exception&) {}
            }
        }
        if (text.empty() || text.size() > 65536) {
            respond(http::status::bad_request, Json{{"ok", false}, {"message", "Text must be 1..65536 bytes"}, {"error", "Text must be 1..65536 bytes"}}.dump(), "application/json");
            return;
        }
        stream_.expires_after(std::chrono::seconds(20));
        auto exec = stream_.get_executor();
        std::thread([self = shared_from_this(), exec, hook_path, text = std::move(text)]() mutable {
            std::string err;
            const bool ok = run_clipboard_sync(hook_path, text, err);
            const size_t nbytes = text.size();
            net::post(exec, [self, ok, err = std::move(err), nbytes]() {
                Json payload{{"ok", ok}, {"bytes", nbytes}};
                if (!ok) {
                    payload["message"] = err;
                    payload["error"] = err;
                }
                self->respond(ok ? http::status::ok : http::status::service_unavailable,
                    payload.dump(), "application/json");
            });
        }).detach();
        return;
    }
    if (request.method() == http::verb::get && target == "/api/snapshot") {
        touch_snapshot_demand(app_.settings.runtime_dir);
        bool cold_missing = false;
        try {
            auto frame = app_.snapshots.latest();
            respond(http::status::ok, std::move(frame.jpeg), "image/jpeg", false, frame.generated_at_ms);
            return;
        } catch (const std::runtime_error& initial_error) {
            if (app_.snapshots.mode().is_null()) {
                respond(http::status::service_unavailable, initial_error.what());
                return;
            }
            cold_missing = (std::string_view(initial_error.what()) == "No current video frame");
        }
        stream_.expires_after(std::chrono::seconds(8));
        auto exec = stream_.get_executor();
        const int wait_ms = cold_missing ? 3800 : 2200;
        std::thread([self = shared_from_this(), exec, wait_ms]() {
            const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(wait_ms);
            std::string last_err = "No current video frame";
            while (std::chrono::steady_clock::now() < deadline) {
                std::this_thread::sleep_for(std::chrono::milliseconds(80));
                try {
                    auto frame = self->app_.snapshots.latest();
                    net::post(exec, [self, frame = std::move(frame)]() mutable {
                        self->respond(http::status::ok, std::move(frame.jpeg), "image/jpeg", false, frame.generated_at_ms);
                    });
                    return;
                } catch (const std::runtime_error& error) {
                    last_err = error.what();
                }
            }
            net::post(exec, [self, last_err = std::move(last_err)]() {
                self->respond(http::status::service_unavailable, last_err);
            });
        }).detach();
        return;
    }
    if (request.method() == http::verb::post && target == "/api/hid") {
        if (!origin_ok(request[http::field::origin])) {
            respond(http::status::forbidden, "Origin rejected");
            return;
        }
        Automation::Batch events;
        try {
            events = Automation::parse(Json::parse(request.body()).at("events"));
        } catch (const std::exception& error) {
            respond(http::status::bad_request, error.what());
            return;
        }
        if (app_.control_busy()) {
            respond(http::status::conflict, "Another client has control");
            return;
        }
        if (!app_.hid.ready()) {
            respond(http::status::service_unavailable, "USB host disconnected");
            return;
        }
        stream_.expires_after(std::chrono::seconds(15));
        std::make_shared<Automation>(stream_.get_executor(), app_, std::move(events),
            [self = shared_from_this()](bool ok, std::string message) {
                const auto completed = std::chrono::duration_cast<std::chrono::milliseconds>(
                    std::chrono::system_clock::now().time_since_epoch()).count();
                self->respond(ok ? http::status::ok : http::status::service_unavailable,
                    Json{{"ok", ok}, {"message", message}, {"completed_at_ms", completed}}.dump(),
                    "application/json");
            })->run();
        return;
    }
    if (ws::is_upgrade(request) && (target == "/ws" || target == "/ws?takeover=1")) {
        const bool takeover = (target == "/ws?takeover=1");
        if (!origin_ok(request[http::field::origin])) {
            respond(http::status::forbidden, "Origin rejected");
            return;
        }
        if (!app_.hid.ready()) {
            respond(http::status::service_unavailable, "USB host disconnected");
            return;
        }
        if (app_.automation_busy) {
            respond(http::status::conflict, "AI automation has control");
            return;
        }
        if (auto existing = app_.controller.lock()) {
            if (!takeover) {
                respond(http::status::conflict, "Another client has control");
                return;
            }
            existing->preempt();
        }
        stream_.expires_never();
        std::make_shared<Control>(std::move(stream_), app_)->accept(std::move(request));
        return;
    }
    respond(http::status::not_found, "Not found");
}
} // namespace ipkvm
