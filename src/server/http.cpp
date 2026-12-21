#include "http.hpp"
#include "app.hpp"

#include <iostream>
#include <utility>

namespace ipkvm {
void Http::respond(http::status code,std::string body,std::string mime,bool cookie,long long frame_ms) {
    auto res=std::make_shared<http::response<http::string_body>>(code,11);
    res->set(http::field::content_type,mime);
    res->set(http::field::cache_control,"no-store");
    res->set("X-Content-Type-Options","nosniff");
    res->set("X-Frame-Options","DENY");
    if(frame_ms) res->set("X-Frame-Time-Ms", std::to_string(frame_ms));
    if(cookie) res->set(http::field::set_cookie,"ipkvm="+app_.session+"; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800");
    res->body()=std::move(body); res->prepare_payload(); res->keep_alive(false);
    http::async_write(stream_,*res,[self=shared_from_this(),res](beast::error_code,size_t){
        beast::error_code ignored; self->stream_.socket().shutdown(tcp::socket::shutdown_send,ignored);
    });
}

Http::Http(tcp::socket socket,App& app):stream_(std::move(socket)),app_(app) {parser_.body_limit(131072);}

void Http::run() {
    stream_.expires_after(std::chrono::seconds(10));
    http::async_read(stream_,buffer_,parser_,[self=shared_from_this()](beast::error_code ec,size_t){
        if(ec) return;
        try {self->route();} catch(const std::exception& e) {
            std::cerr<<e.what()<<'\n'; self->respond(http::status::internal_server_error,"Request failed");
        }
    });
}
} // namespace ipkvm
