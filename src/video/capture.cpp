#include "capture.hpp"

#include <cerrno>
#include <chrono>
#include <cmath>
#include <fcntl.h>
#include <poll.h>
#include <stdexcept>
#include <system_error>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <unistd.h>

namespace ipkvm::video {
namespace {
int call(int fd, unsigned long request, void* value) {
    int result;
    do { result = ::ioctl(fd, request, value); } while (result < 0 && errno == EINTR);
    return result;
}

void checked(int fd, unsigned long request, void* value, const char* operation) {
    if (call(fd, request, value) < 0)
        throw std::system_error(errno, std::generic_category(), operation);
}
} // namespace

Capture::Capture(const std::string& device) {
    try {
        fd_ = ::open(device.c_str(), O_RDWR | O_NONBLOCK | O_CLOEXEC);
        if (fd_ < 0) throw std::system_error(errno, std::generic_category(), "open capture");

        v4l2_capability cap{};
        checked(fd_, VIDIOC_QUERYCAP, &cap, "VIDIOC_QUERYCAP");
        const auto caps = (cap.capabilities & V4L2_CAP_DEVICE_CAPS) ? cap.device_caps : cap.capabilities;
        if (!(caps & V4L2_CAP_STREAMING) || !(caps & V4L2_CAP_VIDEO_CAPTURE_MPLANE))
            throw std::runtime_error("Need V4L2 multi-planar streaming capture");

        v4l2_dv_timings timing{};
        checked(fd_, VIDIOC_QUERY_DV_TIMINGS, &timing, "VIDIOC_QUERY_DV_TIMINGS");
        if (timing.type != V4L2_DV_BT_656_1120 || timing.bt.interlaced)
            throw std::runtime_error("Only progressive HDMI timing is supported");
        const auto& bt = timing.bt;
        const std::uint64_t total_w = std::uint64_t(bt.width) + bt.hfrontporch + bt.hsync + bt.hbackporch;
        const std::uint64_t total_h = std::uint64_t(bt.height) + bt.vfrontporch + bt.vsync + bt.vbackporch;
        if (!total_w || !total_h) throw std::runtime_error("Invalid HDMI timing");
        const auto fps = std::lround(double(bt.pixelclock) / double(total_w * total_h));

        v4l2_format fmt{};
        fmt.type = type_;
        checked(fd_, VIDIOC_G_FMT, &fmt, "VIDIOC_G_FMT");
        const auto& pix = fmt.fmt.pix_mp;
        if (pix.num_planes != 1 || pix.width != bt.width || pix.height != bt.height ||
            pix.field != V4L2_FIELD_NONE || !pix.width || !pix.height ||
            pix.width % 2 || pix.height % 2 || pix.width > 2560 || pix.height > 1440 || fps < 1 || fps > 60)
            throw std::runtime_error("Unsettled or unsupported HDMI mode (first version: progressive, up to 1440p60, one plane)");

        format_ = {pix.width, pix.height, pix.plane_fmt[0].bytesperline,
                   pix.plane_fmt[0].sizeimage, pix.pixelformat, unsigned(fps), pix.quantization};
        std::uint64_t required = std::uint64_t(format_.stride) * format_.height;
        if (format_.fourcc == V4L2_PIX_FMT_BGR24) {
            if (format_.stride < format_.width * 3) throw std::runtime_error("Invalid BGR stride");
        } else if (format_.fourcc == V4L2_PIX_FMT_NV12) {
            if (format_.stride < format_.width || format_.stride % 2) throw std::runtime_error("Invalid NV12 stride");
            required = required * 3 / 2;
        } else if (format_.fourcc == V4L2_PIX_FMT_NV24) {
            if (format_.stride < format_.width) throw std::runtime_error("Invalid NV24 stride");
            required *= 3;
        } else {
            throw std::runtime_error("Only BGR3, NV12 and NV24 are supported in the native encoder");
        }
        if (required != format_.size) throw std::runtime_error("Unsupported capture padding");

        v4l2_event_subscription subscription{};
        subscription.type = V4L2_EVENT_SOURCE_CHANGE;
        if (call(fd_, VIDIOC_SUBSCRIBE_EVENT, &subscription) < 0 && errno != EINVAL && errno != ENOTTY)
            throw std::system_error(errno, std::generic_category(), "subscribe source change");

        v4l2_requestbuffers req{};
        req.type = type_;
        req.memory = V4L2_MEMORY_MMAP;
        req.count = 4;
        checked(fd_, VIDIOC_REQBUFS, &req, "VIDIOC_REQBUFS");
        if (req.count < 2 || req.count > 16) throw std::runtime_error("Unexpected capture buffer count");
        buffers_.resize(req.count);
        for (unsigned i = 0; i < req.count; ++i) {
            v4l2_plane plane{};
            v4l2_buffer buf{};
            buf.type = type_;
            buf.memory = V4L2_MEMORY_MMAP;
            buf.index = i;
            buf.length = 1;
            buf.m.planes = &plane;
            checked(fd_, VIDIOC_QUERYBUF, &buf, "VIDIOC_QUERYBUF");
            if (plane.length < format_.size || plane.length > 64U * 1024 * 1024)
                throw std::runtime_error("Invalid capture buffer length");
            auto& owned = buffers_[i];
            owned.length = plane.length;
            owned.mapping = ::mmap(nullptr, plane.length, PROT_READ | PROT_WRITE,
                                   MAP_SHARED, fd_, plane.m.mem_offset);
            if (owned.mapping == MAP_FAILED) {
                owned.mapping = nullptr;
                throw std::system_error(errno, std::generic_category(), "mmap capture");
            }
            v4l2_exportbuffer export_buffer{};
            export_buffer.type = type_;
            export_buffer.index = i;
            export_buffer.plane = 0;
            export_buffer.flags = O_CLOEXEC | O_RDWR;
            checked(fd_, VIDIOC_EXPBUF, &export_buffer, "VIDIOC_EXPBUF");
            owned.fd = export_buffer.fd;
            requeue(i);
        }
        checked(fd_, VIDIOC_STREAMON, &type_, "VIDIOC_STREAMON");
        streaming_ = true;
    } catch (...) {
        close();
        throw;
    }
}

Capture::~Capture() { close(); }

void Capture::close() noexcept {
    if (streaming_) call(fd_, VIDIOC_STREAMOFF, &type_);
    streaming_ = false;
    for (auto& buffer : buffers_) {
        if (buffer.mapping) ::munmap(buffer.mapping, buffer.length);
        if (buffer.fd >= 0) ::close(buffer.fd);
    }
    buffers_.clear();
    if (fd_ >= 0) ::close(fd_);
    fd_ = -1;
}

std::optional<CapturedFrame> Capture::dequeue(const volatile std::sig_atomic_t& stop) {
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(2);
    while (!stop) {
        if (std::chrono::steady_clock::now() >= deadline) throw std::runtime_error("Capture stalled for 2 seconds");
        pollfd pfd{fd_, POLLIN | POLLPRI, 0};
        const auto ready = ::poll(&pfd, 1, 100);
        if (ready < 0) {
            if (errno == EINTR) continue;
            throw std::system_error(errno, std::generic_category(), "poll capture");
        }
        if (pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) throw std::runtime_error("Capture device disconnected");
        if (!ready) continue;
        if (pfd.revents & POLLPRI) {
            v4l2_event event{};
            while (call(fd_, VIDIOC_DQEVENT, &event) == 0) {
                if (event.type == V4L2_EVENT_SOURCE_CHANGE)
                    throw std::runtime_error("HDMI source changed; capture must be reopened");
            }
            if (errno != EAGAIN) throw std::system_error(errno, std::generic_category(), "VIDIOC_DQEVENT");
        }
        if (!(pfd.revents & POLLIN)) continue;
        v4l2_plane plane{};
        v4l2_buffer buf{};
        buf.type = type_;
        buf.memory = V4L2_MEMORY_MMAP;
        buf.length = 1;
        buf.m.planes = &plane;
        if (call(fd_, VIDIOC_DQBUF, &buf) < 0) {
            if (errno == EAGAIN) continue;
            throw std::system_error(errno, std::generic_category(), "VIDIOC_DQBUF");
        }
        if (buf.index >= buffers_.size() || !buffers_[buf.index].queued)
            throw std::runtime_error("Invalid dequeued buffer index/state");
        buffers_[buf.index].queued = false;
        if (plane.data_offset || plane.bytesused < format_.size || plane.bytesused > buffers_[buf.index].length)
            throw std::runtime_error("Invalid captured frame size or offset");
        return CapturedFrame{buf.index, buf.sequence, plane.bytesused, buf.flags,
                             std::int64_t(buf.timestamp.tv_sec) * 1000000 + buf.timestamp.tv_usec};
    }
    return std::nullopt;
}

void Capture::requeue(unsigned index) {
    if (index >= buffers_.size() || buffers_[index].queued) throw std::runtime_error("Invalid capture requeue");
    v4l2_plane plane{};
    plane.length = buffers_[index].length;
    v4l2_buffer buf{};
    buf.type = type_;
    buf.memory = V4L2_MEMORY_MMAP;
    buf.index = index;
    buf.length = 1;
    buf.m.planes = &plane;
    checked(fd_, VIDIOC_QBUF, &buf, "VIDIOC_QBUF");
    buffers_[index].queued = true;
}
} // namespace ipkvm::video
