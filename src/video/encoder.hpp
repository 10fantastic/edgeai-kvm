#pragma once

#include "capture.hpp"
#include <mpp_buffer.h>
#include <rk_mpi.h>
#include <rk_venc_cfg.h>
#include <cstdint>
#include <vector>

namespace ipkvm::video {
struct EncodedFrame {
    std::vector<unsigned char> bytes;
    std::int64_t pts_us{};
};

class Encoder {
public:
    Encoder(const Format& format, const std::vector<DmaBuffer>& buffers, unsigned bitrate, bool hevc = false);
    ~Encoder();
    Encoder(const Encoder&) = delete;
    Encoder& operator=(const Encoder&) = delete;
    EncodedFrame encode(const CapturedFrame& frame);

private:
    Format format_;
    const std::vector<DmaBuffer>& capture_buffers_;
    unsigned input_stride_{}, input_height_{};
    MppCtx context_ = nullptr;
    MppApi* api_ = nullptr;
    MppEncCfg config_ = nullptr;
    std::vector<MppBuffer> buffers_;
    MppBufferGroup conversion_group_ = nullptr;
    MppBuffer conversion_buffer_ = nullptr;
    unsigned char* conversion_data_ = nullptr;
    MppFrameFormat pixel_format_{};
    void close() noexcept;
};
} // namespace ipkvm::video
