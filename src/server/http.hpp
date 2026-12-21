#pragma once

#include "network.hpp"
#include <memory>
#include <string>

namespace ipkvm {
struct App;

class Http : public std::enable_shared_from_this<Http> {
    beast::tcp_stream stream_;
    beast::flat_buffer buffer_;
    http::request_parser<http::string_body> parser_;
    App& app_;
    void respond(http::status code, std::string body,
                 std::string mime="text/plain; charset=utf-8", bool cookie=false,
                 long long frame_ms=0);
    void route();
public:
    Http(tcp::socket socket, App& app);
    void run();
};
} // namespace ipkvm
