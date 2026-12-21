#include "control.hpp"
#include "app.hpp"

#include <iostream>
#include <stdexcept>
#include <utility>

namespace ipkvm {
void Control::finish() {
    if (app_.controller.lock().get()==this) {
        app_.controller.reset();
        try { app_.hid.release(); } catch (const std::exception& e) { std::cerr<<e.what()<<'\n'; }
    }
}

void Control::close_preempted() {
    if (closing_ || writing_) return;
    closing_ = true;
    socket_.set_option(ws::stream_base::timeout{std::chrono::seconds(2), ws::stream_base::none(), false});
    socket_.async_close(ws::close_reason{static_cast<ws::close_code>(4001), "Control taken over"},[self=shared_from_this()](beast::error_code){
        beast::error_code ignored;
        beast::get_lowest_layer(self->socket_).socket().cancel(ignored);
        beast::get_lowest_layer(self->socket_).socket().shutdown(tcp::socket::shutdown_both,ignored);
        beast::get_lowest_layer(self->socket_).socket().close(ignored);
    });
}

void Control::read() {
    socket_.async_read(buffer_,[self=shared_from_this()](beast::error_code ec,size_t){
        if(ec) { self->finish(); return; }
        if(self->preempted_) {
            self->buffer_.consume(self->buffer_.size());
            self->close_preempted();
            return;
        }
        try {
            if (!self->socket_.got_text()) throw std::runtime_error("Text messages required");
            self->app_.hid.event(input::parse_event(Json::parse(beast::buffers_to_string(self->buffer_.data()))));
            self->buffer_.consume(self->buffer_.size());
        } catch(const std::exception& e) {
            std::cerr<<"Control rejected: "<<e.what()<<'\n';
            self->finish();
            self->closing_ = true;
            self->socket_.async_close(ws::close_code::policy_error,[self](beast::error_code){});
            return;
        }
        self->writing_ = true;
        self->socket_.text(true);
        self->socket_.async_write(net::buffer(self->reply_),[self](beast::error_code e,size_t){
            self->writing_ = false;
            if(self->preempted_) { self->close_preempted(); return; }
            if(e) self->finish(); else self->read();
        });
    });
}

Control::Control(beast::tcp_stream stream,App& app):socket_(std::move(stream)),app_(app) {}

void Control::disconnect() {
    preempted_ = true;
    closing_ = true;
    finish();
    beast::error_code ignored;
    beast::get_lowest_layer(socket_).socket().cancel(ignored);
    beast::get_lowest_layer(socket_).socket().shutdown(tcp::socket::shutdown_both,ignored);
    beast::get_lowest_layer(socket_).socket().close(ignored);
}

void Control::preempt() {
    preempted_ = true;
    finish();
    close_preempted();
}

void Control::accept(http::request<http::string_body> req) {
    app_.controller=shared_from_this();
    app_.hid.release();
    socket_.read_message_max(2048);
    socket_.set_option(ws::stream_base::timeout{std::chrono::seconds(10),std::chrono::seconds(15),true});
    writing_ = true;
    socket_.async_accept(req,[self=shared_from_this()](beast::error_code ec){
        self->writing_ = false;
        if(self->preempted_) { self->close_preempted(); return; }
        if(ec) self->finish(); else self->read();
    });
}
} // namespace ipkvm
