#include "server.hpp"
#include "app.hpp"
#include "control.hpp"
#include "http.hpp"

#include <csignal>
#include <functional>
#include <iostream>
#include <memory>

namespace ipkvm {
int run_server(const std::string& root) {
    try {
        std::signal(SIGPIPE,SIG_IGN);
        net::io_context io(1);
        App app(root);
        tcp::acceptor listener(io,{net::ip::make_address(app.settings.host),
            static_cast<unsigned short>(app.settings.control_port)});
        std::function<void()> accept;
        accept=[&]{listener.async_accept([&](beast::error_code ec,tcp::socket socket){
            if(!ec) std::make_shared<Http>(std::move(socket),app)->run();
            if(listener.is_open()) accept();
        });};
        net::steady_timer timer(io);
        unsigned usb_ticks=0;
        std::function<void()> tick;
        tick=[&]{timer.expires_after(std::chrono::milliseconds(25));timer.async_wait([&](beast::error_code ec){
            if(ec)return;
            try {
                if (++usb_ticks>=10) {
                    usb_ticks=0;app.hid.poll_usb();
                    if (!app.hid.ready()) if (auto control=app.controller.lock()) control->disconnect();
                }
                if(app.hid.active && Clock::now()-app.hid.last>std::chrono::seconds(2)) app.hid.release();
                app.hid.flush();
            }catch(const std::exception& e){std::cerr<<e.what()<<'\n';}
            tick();
        });};
        net::signal_set signals(io,SIGINT,SIGTERM);
        signals.async_wait([&](beast::error_code,int){
            if (auto control=app.controller.lock()) control->disconnect();
            app.hid.release();
            listener.close();
            // Allow queued release reports a short bounded drain before exit.
            auto drain=std::make_shared<net::steady_timer>(io,std::chrono::milliseconds(150));
            drain->async_wait([&,drain](beast::error_code){io.stop();});
        });
        accept();tick();std::cout<<"IP-KVM listening on "<<app.settings.origin()<<std::endl;io.run();
        return 0;
    }catch(const std::exception& e){std::cerr<<e.what()<<'\n';return 1;}
}
} // namespace ipkvm
