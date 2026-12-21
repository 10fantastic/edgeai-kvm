#include "snapshot.hpp"
#include "common/files.hpp"
#include <nlohmann/json.hpp>
#include <chrono>
#include <cerrno>
#include <fcntl.h>
#include <stdexcept>
#include <sys/stat.h>
#include <unistd.h>
#include <utility>

namespace ipkvm::video {
SnapshotStore::SnapshotStore(std::string directory, unsigned max_age_ms)
    : directory_(std::move(directory)), max_age_ms_(max_age_ms) {}

Snapshot SnapshotStore::latest() const {
    // fstat and read use the same inode, even if the producer replaces the path.
    const int fd = ::open((directory_ + "/snapshot.jpg").c_str(), O_RDONLY | O_CLOEXEC);
    if (fd < 0) throw std::runtime_error("No current video frame");
    struct Close { int fd; ~Close() { ::close(fd); } } close{fd};
    struct stat info{};
    if (::fstat(fd, &info) != 0 || !S_ISREG(info.st_mode) || info.st_size < 4 || info.st_size > 16*1024*1024)
        throw std::runtime_error("Invalid snapshot file");
    Snapshot result;
    result.generated_at_ms = static_cast<long long>(info.st_mtim.tv_sec)*1000 + info.st_mtim.tv_nsec/1000000;
    const auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
    if (now < result.generated_at_ms || now-result.generated_at_ms > max_age_ms_)
        throw std::runtime_error("Video frame is stale");
    result.jpeg.resize(static_cast<std::size_t>(info.st_size));
    std::size_t offset = 0;
    while (offset < result.jpeg.size()) {
        const auto count = ::read(fd, result.jpeg.data()+offset, result.jpeg.size()-offset);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) throw std::runtime_error("Incomplete video frame");
        offset += static_cast<std::size_t>(count);
    }
    const auto& jpeg = result.jpeg;
    if (static_cast<unsigned char>(jpeg[0]) != 0xff || static_cast<unsigned char>(jpeg[1]) != 0xd8 ||
        static_cast<unsigned char>(jpeg[jpeg.size()-2]) != 0xff || static_cast<unsigned char>(jpeg.back()) != 0xd9)
        throw std::runtime_error("Invalid JPEG markers");
    return result;
}

nlohmann::json SnapshotStore::mode() const {
    struct stat info{};
    if (::stat((directory_ + "/video-mode.json").c_str(), &info) != 0) return nullptr;
    return nlohmann::json::parse(read_file(directory_ + "/video-mode.json"));
}
}
