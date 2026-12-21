#pragma once

#include "network.hpp"
#include "input/reports.hpp"
#include <functional>
#include <memory>
#include <vector>

namespace ipkvm {
struct App;
// Runs one bounded batch on the Asio thread, sharing ownership with the browser.
class Automation : public std::enable_shared_from_this<Automation> {
public:
    struct Step { input::Event event; unsigned delay_ms; };
    using Batch = std::vector<Step>;
private:
    App& app_;
    net::steady_timer timer_;
    Batch events_;
    std::size_t next_ = 0;
    bool releasing_ = false;
    Clock::time_point deadline_;
    std::function<void(bool, std::string)> reply_;
    void step();
    void finish(bool ok, std::string message);
public:
    Automation(net::any_io_executor executor, App& app, Batch events,
               std::function<void(bool, std::string)> reply);
    static Batch parse(const Json& events);
    void run();
    void cancel();
};
} // namespace ipkvm
