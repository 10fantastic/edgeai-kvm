#include "encoder.hpp"

#include <mpp_frame.h>
#include <mpp_packet.h>
#include <rk_venc_cmd.h>
#include <rk_venc_rc.h>
#include <chrono>
#include <cerrno>
#include <linux/dma-buf.h>
#include <sys/ioctl.h>
#include <cstring>
#if defined(__ARM_NEON)
#include <arm_neon.h>
#endif
#include <stdexcept>
#include <string>

namespace ipkvm::video {
namespace {
// Compatibility for target MPP 1.5: synchronize CPU writes through DMA-BUF.
MPP_RET target_buffer_sync(MppBuffer buffer, bool end) {
    dma_buf_sync sync{};
    sync.flags = DMA_BUF_SYNC_RW | (end ? DMA_BUF_SYNC_END : DMA_BUF_SYNC_START);
    int result;
    do { result = ioctl(mpp_buffer_get_fd(buffer), DMA_BUF_IOCTL_SYNC, &sync); }
    while (result < 0 && (errno == EINTR || errno == EAGAIN));
    return result == 0 ? MPP_OK : MPP_NOK;
}

void checked(MPP_RET result, const char* operation) {
    if (result != MPP_OK)
        throw std::runtime_error(std::string(operation) + " failed: " + std::to_string(result));
}

struct FrameHandle {
    MppFrame value = nullptr;
    ~FrameHandle() { if (value) mpp_frame_deinit(&value); }
};

struct PacketHandle {
    MppPacket value = nullptr;
    ~PacketHandle() { if (value) mpp_packet_deinit(&value); }
};

// NV24 stores Y followed by full-resolution interleaved CbCr. NV12 keeps Y
// and averages each 2x2 chroma block, retaining the CbCr byte order.
void nv24_to_nv12(const unsigned char* src, const Format& format,
                  unsigned char* dst, unsigned stride, unsigned height) {
    for (unsigned y = 0; y < format.height; ++y)
        std::memcpy(dst + y * stride, src + y * format.stride, format.width);

    src += format.stride * format.height;
    dst += stride * height;
    const unsigned src_uv_stride = 2 * format.stride;
    for (unsigned y = 0; y < format.height; y += 2) {
        const auto* top = src + y * src_uv_stride;
        const auto* bottom = top + src_uv_stride;
        auto* uv = dst + (y / 2) * stride;
        unsigned x = 0;
#if defined(__ARM_NEON)
        for (; x + 32 <= format.width; x += 32) {
            const auto a = vld4q_u8(top + 2 * x);
            const auto b = vld4q_u8(bottom + 2 * x);
            uint8x16x2_t result;
            for (unsigned c = 0; c < 2; ++c) {
                const auto a0 = a.val[c], a1 = a.val[c + 2];
                const auto b0 = b.val[c], b1 = b.val[c + 2];
                const auto lo = vaddq_u16(vaddl_u8(vget_low_u8(a0), vget_low_u8(a1)),
                                           vaddl_u8(vget_low_u8(b0), vget_low_u8(b1)));
                const auto hi = vaddq_u16(vaddl_u8(vget_high_u8(a0), vget_high_u8(a1)),
                                           vaddl_u8(vget_high_u8(b0), vget_high_u8(b1)));
                result.val[c] = vcombine_u8(vrshrn_n_u16(lo, 2), vrshrn_n_u16(hi, 2));
            }
            vst2q_u8(uv + x, result);
        }
#endif
        for (; x < format.width; x += 2) {
            for (unsigned c = 0; c < 2; ++c) {
                const unsigned i = 2 * x + c;
                uv[x + c] = (top[i] + top[i + 2] + bottom[i] + bottom[i + 2] + 2) / 4;
            }
        }
    }
}
} // namespace

Encoder::Encoder(const Format& format, const std::vector<DmaBuffer>& buffers, unsigned bitrate, bool hevc)
    : format_(format), capture_buffers_(buffers) {
    try {
        const bool convert_nv24 = format.fourcc == V4L2_PIX_FMT_NV24;
        input_stride_ = convert_nv24 ? (format.width + 15) & ~15U : format.stride;
        input_height_ = convert_nv24 ? (format.height + 15) & ~15U : format.height;
        pixel_format_ = format.fourcc == V4L2_PIX_FMT_BGR24 ? MPP_FMT_BGR888 : MPP_FMT_YUV420SP;
        checked(mpp_create(&context_, &api_), "mpp_create");
        RK_S64 timeout_ms = 500;
        checked(api_->control(context_, MPP_SET_INPUT_TIMEOUT, &timeout_ms), "input timeout");
        checked(api_->control(context_, MPP_SET_OUTPUT_TIMEOUT, &timeout_ms), "output timeout");
        checked(mpp_init(context_, MPP_CTX_ENC, hevc ? MPP_VIDEO_CodingHEVC : MPP_VIDEO_CodingAVC), "mpp_init");
        checked(mpp_enc_cfg_init(&config_), "mpp_enc_cfg_init");
        checked(api_->control(context_, MPP_ENC_GET_CFG, config_), "MPP_ENC_GET_CFG");
        const auto set = [this](const char* key, RK_S32 value) {
            checked(mpp_enc_cfg_set_s32(config_, key, value), key);
        };
        set("prep:width", format.width);
        set("prep:height", format.height);
        set("prep:hor_stride", input_stride_);
        set("prep:ver_stride", input_height_);
        set("prep:format", pixel_format_);
        // Do not force full range onto limited-range HDMI YUV input.
        set("prep:range", format.fourcc == V4L2_PIX_FMT_BGR24 ||
            format.quantization == V4L2_QUANTIZATION_FULL_RANGE ? MPP_FRAME_RANGE_JPEG : MPP_FRAME_RANGE_MPEG);
        set("rc:mode", MPP_ENC_RC_MODE_CBR);
        set("rc:fps_in_flex", 0);
        set("rc:fps_in_num", format.fps);
        set("rc:fps_in_denorm", 1);
        set("rc:fps_out_flex", 0);
        set("rc:fps_out_num", format.fps);
        set("rc:fps_out_denorm", 1);
        set("rc:bps_target", bitrate);
        set("rc:bps_min", bitrate * 15 / 16);
        set("rc:bps_max", bitrate * 17 / 16);
        set("rc:gop", format.fps);
        set("rc:max_reenc_times", 0);
        set("rc:qp_init", -1);
        set("rc:qp_min", 10);
        set("rc:qp_max", 51);
        set("rc:qp_min_i", 10);
        set("rc:qp_max_i", 51);
        set("codec:type", hevc ? MPP_VIDEO_CodingHEVC : MPP_VIDEO_CodingAVC);
        if (!hevc) {
        set("h264:profile", 100);
        // 1440p60 requires level 5.1; retain 4.2 for the existing 1080p path.
        set("h264:level", format.width > 1920 || format.height > 1080 ? 51 : 42);
        set("h264:cabac_en", 1);
        set("h264:trans8x8", 1);
        }
        checked(api_->control(context_, MPP_ENC_SET_CFG, config_), "MPP_ENC_SET_CFG");
        MppEncHeaderMode headers = MPP_ENC_HEADER_MODE_EACH_IDR;
        checked(api_->control(context_, MPP_ENC_SET_HEADER_MODE, &headers), "SPS/PPS at each IDR");
        MppEncSeiMode sei = MPP_ENC_SEI_MODE_DISABLE;
        checked(api_->control(context_, MPP_ENC_SET_SEI_CFG, &sei), "disable SEI");

        if (convert_nv24) {
            const std::size_t luma_size = std::size_t(input_stride_) * input_height_;
            checked(mpp_buffer_group_get_internal(&conversion_group_, MPP_BUFFER_TYPE_DMA_HEAP),
                    "allocate NV12 buffer group");
            checked(mpp_buffer_get(conversion_group_, &conversion_buffer_, luma_size * 3 / 2),
                    "allocate NV12 buffer");
            conversion_data_ = static_cast<unsigned char*>(mpp_buffer_get_ptr(conversion_buffer_));
            if (!conversion_data_) throw std::runtime_error("map NV12 buffer failed");
            checked(target_buffer_sync(conversion_buffer_, false), "begin NV12 padding write");
            std::memset(conversion_data_, format.quantization == V4L2_QUANTIZATION_FULL_RANGE ? 0 : 16,
                        luma_size);
            std::memset(conversion_data_ + luma_size, 128, luma_size / 2);
            checked(target_buffer_sync(conversion_buffer_, true), "end NV12 padding write");
        } else {
            buffers_.resize(buffers.size(), nullptr);
            for (std::size_t i = 0; i < buffers.size(); ++i) {
                MppBufferInfo info{};
                info.type = MPP_BUFFER_TYPE_EXT_DMA;
                info.fd = buffers[i].fd;
                info.size = buffers[i].length;
                checked(mpp_buffer_import(&buffers_[i], &info), "import capture DMA-BUF");
            }
        }
    } catch (...) {
        close();
        throw;
    }
}

Encoder::~Encoder() { close(); }

void Encoder::close() noexcept {
    // Stop all hardware work before releasing imports or returning V4L2 buffers.
    if (context_) {
        api_->reset(context_);
        mpp_destroy(context_);
    }
    context_ = nullptr;
    for (auto buffer : buffers_) if (buffer) mpp_buffer_put(buffer);
    buffers_.clear();
    if (conversion_buffer_) mpp_buffer_put(conversion_buffer_);
    if (conversion_group_) mpp_buffer_group_put(conversion_group_);
    if (config_) mpp_enc_cfg_deinit(config_);
    config_ = nullptr;
}

EncodedFrame Encoder::encode(const CapturedFrame& captured) {
    if (captured.index >= capture_buffers_.size()) throw std::runtime_error("Encoder buffer index out of range");
    MppBuffer input;
    if (conversion_buffer_) {
        const auto* src = static_cast<const unsigned char*>(capture_buffers_[captured.index].mapping);
        checked(target_buffer_sync(conversion_buffer_, false), "begin NV12 frame write");
        nv24_to_nv12(src, format_, conversion_data_, input_stride_, input_height_);
        checked(target_buffer_sync(conversion_buffer_, true), "end NV12 frame write");
        input = conversion_buffer_;
    } else {
        input = buffers_[captured.index];
    }
    FrameHandle frame;
    checked(mpp_frame_init(&frame.value), "mpp_frame_init");
    mpp_frame_set_width(frame.value, format_.width);
    mpp_frame_set_height(frame.value, format_.height);
    mpp_frame_set_hor_stride(frame.value, input_stride_);
    mpp_frame_set_ver_stride(frame.value, input_height_);
    mpp_frame_set_fmt(frame.value, pixel_format_);
    mpp_frame_set_pts(frame.value, captured.timestamp_us);
    mpp_frame_set_buffer(frame.value, input);
    checked(api_->encode_put_frame(context_, frame.value), "encode_put_frame");

    EncodedFrame output;
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(2);
    for (;;) {
        if (std::chrono::steady_clock::now() >= deadline) throw std::runtime_error("Encode frame deadline exceeded");
        PacketHandle packet;
        checked(api_->encode_get_packet(context_, &packet.value), "encode_get_packet");
        if (!packet.value) throw std::runtime_error("No encoded packet before timeout");
        output.pts_us = mpp_packet_get_pts(packet.value);
        if (output.pts_us != captured.timestamp_us) throw std::runtime_error("Unexpected encoded PTS/order");
        auto* data = static_cast<const unsigned char*>(mpp_packet_get_pos(packet.value));
        const auto length = mpp_packet_get_length(packet.value);
        if (!data || !length || length > 16U * 1024 * 1024 || output.bytes.size() + length > 16U * 1024 * 1024)
            throw std::runtime_error("Invalid encoded access unit size");
        output.bytes.insert(output.bytes.end(), data, data + length);
        if (!mpp_packet_is_partition(packet.value) || mpp_packet_is_eoi(packet.value)) break;
    }
    return output;
}
} // namespace ipkvm::video
