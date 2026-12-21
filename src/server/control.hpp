#pragma once

#include "network.hpp"
#include <memory>
#include <string>

namespace ipkvm {
struct App;

class Control : public std::enable_shared_from_this<Control> {
    ws::stream<beast::tcp_stream> socket_;
    beast::flat_buffer buffer_;
    App& app_;
    std::string reply_="{\"type\":\"ack\"}";
    void finish();
    void read();
public:
    Control(beast::tcp_stream stream, App& app);
    void disconnect();
    void accept(http::request<http::string_body> req);
};
} // namespace ipkvm
