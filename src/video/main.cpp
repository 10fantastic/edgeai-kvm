#include "capture.hpp"
#include "encoder.hpp"

#include <cerrno>
#include <chrono>
#include <csignal>
#include <fcntl.h>
#include <fstream>
#include <iostream>
#include <poll.h>
#include <stdexcept>
#include <string>
#include <system_error>
#include <thread>
#include <unistd.h>

namespace {
volatile std::sig_atomic_t stopped = 0;
void stop(int) { stopped = 1; }
using Clock = std::chrono::steady_clock;

// A failed or stalled FIFO reader must not hold capture buffers indefinitely.
class Output {
    int fd_ = -1;
public:
    explicit Output(const std::string& path) {
        const auto deadline = Clock::now() + std::chrono::seconds(5);
        while (!stopped) {
            fd_ = ::open(path.c_str(), O_WRONLY | O_CREAT | O_TRUNC | O_NONBLOCK | O_CLOEXEC, 0644);
            if (fd_ >= 0) return;
            if (errno != ENXIO) throw std::system_error(errno, std::generic_category(), "open output");
            if (Clock::now() >= deadline) throw std::runtime_error("No FIFO reader for 5 seconds");
            std::this_thread::sleep_for(std::chrono::milliseconds(50));
        }
        throw std::runtime_error("Stopped while opening output");
    }
    ~Output() { if (fd_ >= 0) ::close(fd_); }
    Output(const Output&) = delete;
    Output& operator=(const Output&) = delete;
    void write(const std::vector<unsigned char>& data) {
        std::size_t offset = 0;
        const auto deadline = Clock::now() + std::chrono::seconds(2);
        while (offset < data.size()) {
            if (stopped) throw std::runtime_error("Stopped while writing output");
            if (Clock::now() >= deadline) throw std::runtime_error("Output stalled for 2 seconds");
            const auto written = ::write(fd_, data.data() + offset, data.size() - offset);
            if (written > 0) { offset += std::size_t(written); continue; }
            if (written < 0 && errno == EINTR) continue;
            if (written < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
                pollfd pfd{fd_, POLLOUT, 0};
                const auto ready = ::poll(&pfd, 1, 100);
                if (ready < 0 && errno != EINTR) throw std::system_error(errno, std::generic_category(), "poll output");
                if (pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) throw std::runtime_error("FIFO reader closed");
                continue;
            }
            throw std::system_error(written < 0 ? errno : EIO, std::generic_category(), "write output");
        }
    }
};

unsigned number(const std::string& text) {
    if (text.empty() || text.find_first_not_of("0123456789") != std::string::npos)
        throw std::runtime_error("Expected a nonnegative integer");
    const auto value = std::stoull(text);
    if (value > 100000000) throw std::runtime_error("Argument too large");
    return unsigned(value);
}
} // namespace

int main(int argc, char** argv) {
    try {
        std::string device = "/dev/video0", path, metadata_path;
        std::string codec = "h264";
        unsigned limit = 0, bitrate = 8000000, warmup = 8;
        for (int i = 1; i < argc; ++i) {
            const std::string arg = argv[i];
            if (arg == "--help") {
                std::cout << "ipkvm-video --output FILE_OR_FIFO [--device /dev/video0] [--frames N]\n"
                             "            [--codec h264|h265] [--bitrate BPS] [--warmup N] [--metadata CSV]\n"
                             "N=0 frames means continuous; BGR3/NV12/NV24 up to 1440p60.\n";
                return 0;
            }
            if (i + 1 >= argc) throw std::runtime_error("Missing argument value");
            const std::string value = argv[++i];
            if (arg == "--device") device = value;
            else if (arg == "--output") path = value;
            else if (arg == "--frames") limit = number(value);
            else if (arg == "--codec") codec = value;
            else if (arg == "--bitrate") bitrate = number(value);
            else if (arg == "--warmup") warmup = number(value);
            else if (arg == "--metadata") metadata_path = value;
            else throw std::runtime_error("Unknown argument: " + arg);
        }
        if ((codec != "h264" && codec != "h265") || path.empty() || path == metadata_path || bitrate < 100000 || bitrate > 50000000 || warmup > 120)
            throw std::runtime_error("Need --output; bitrate 100000..50000000; warmup 0..120");
        std::signal(SIGPIPE, SIG_IGN);
        std::signal(SIGINT, stop);
        std::signal(SIGTERM, stop);
        Output output(path);
        std::ofstream metadata;
        if (!metadata_path.empty()) {
            metadata.exceptions(std::ios::badbit | std::ios::failbit);
            metadata.open(metadata_path);
            metadata << "frame,sequence,capture_us,packet_pts_us,flags,bytes\n";
        }

        // Destruction is deliberately encoder -> capture, including exception paths.
        ipkvm::video::Capture capture(device);
        ipkvm::video::Encoder encoder(capture.format(), capture.buffers(), bitrate, codec == "h265");
        const auto& fmt = capture.format();
        std::cerr << "Native capture " << fmt.width << 'x' << fmt.height << " stride=" << fmt.stride
                  << " fps=" << fmt.fps << " buffers=" << capture.buffers().size() << '\n';
        unsigned frames = 0, skipped = 0, drops = 0, previous_sequence = 0;
        std::int64_t previous_timestamp = -1;
        const auto started = Clock::now();
        while (!stopped && (!limit || frames < limit)) {
            auto frame = capture.dequeue(stopped);
            if (!frame) break;
            if (skipped < warmup || (frame->flags & V4L2_BUF_FLAG_ERROR)) {
                ++skipped;
                capture.requeue(frame->index);
                continue;
            }
            if (frame->timestamp_us <= previous_timestamp) throw std::runtime_error("Non-increasing capture timestamps");
            if (frames) drops += std::uint32_t(frame->sequence - previous_sequence - 1);
            auto packet = encoder.encode(*frame);
            // Only after receiving the entire encoded frame may HDMI overwrite its input.
            capture.requeue(frame->index);
            output.write(packet.bytes);
            if (metadata.is_open()) metadata << frames << ',' << frame->sequence << ',' << frame->timestamp_us
                << ',' << packet.pts_us << ',' << frame->flags << ',' << packet.bytes.size() << '\n';
            previous_sequence = frame->sequence;
            previous_timestamp = frame->timestamp_us;
            ++frames;
            if (frames % 300 == 0) std::cerr << "frames=" << frames << " sequence_gaps=" << drops << '\n';
        }
        if (metadata.is_open()) metadata.flush();
        const double seconds = std::chrono::duration<double>(Clock::now() - started).count();
        std::cerr << "Completed frames=" << frames << " skipped=" << skipped << " sequence_gaps=" << drops
                  << " elapsed_s=" << seconds << '\n';
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "Native video: " << error.what() << '\n';
        return stopped ? 0 : 1;
    }
}
