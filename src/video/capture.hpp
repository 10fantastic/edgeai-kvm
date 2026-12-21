#pragma once

#include <csignal>
#include <cstddef>
#include <cstdint>
#include <linux/videodev2.h>
#include <optional>
#include <string>
#include <vector>

namespace ipkvm::video {

struct Format {
    unsigned width{}, height{}, stride{}, size{}, fourcc{}, fps{}, quantization{};
};

struct DmaBuffer {
    int fd = -1;
    std::size_t length = 0;
    void* mapping = nullptr;
    bool queued = false;
};

struct CapturedFrame {
    unsigned index{}, sequence{}, bytes{}, flags{};
    std::int64_t timestamp_us{};
};

// Owns V4L2 buffers. The encoder must be destroyed before this object.
class Capture {
public:
    explicit Capture(const std::string& device);
    ~Capture();
    Capture(const Capture&) = delete;
    Capture& operator=(const Capture&) = delete;

    const Format& format() const { return format_; }
    const std::vector<DmaBuffer>& buffers() const { return buffers_; }
    std::optional<CapturedFrame> dequeue(const volatile std::sig_atomic_t& stop);
    void requeue(unsigned index);

private:
    int fd_ = -1;
    v4l2_buf_type type_ = V4L2_BUF_TYPE_VIDEO_CAPTURE_MPLANE;
    bool streaming_ = false;
    Format format_;
    std::vector<DmaBuffer> buffers_;
    void close() noexcept;
};
} // namespace ipkvm::video
