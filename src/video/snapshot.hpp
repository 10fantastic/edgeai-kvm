#pragma once
#include <nlohmann/json_fwd.hpp>
#include <string>

namespace ipkvm::video {
struct Snapshot {
    std::string jpeg;
    long long generated_at_ms{};
};

// Reads only the publisher's atomic files. Does not open HDMI or start codecs.
class SnapshotStore {
    std::string directory_;
    unsigned max_age_ms_;
public:
    SnapshotStore(std::string directory, unsigned max_age_ms);
    Snapshot latest() const;
    nlohmann::json mode() const;
};
}
