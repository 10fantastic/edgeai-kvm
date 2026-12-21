#include "files.hpp"
#include <fstream>
#include <stdexcept>

namespace ipkvm {
std::string read_file(const std::string& path) {
    std::ifstream file(path, std::ios::binary);
    if (!file) throw std::runtime_error("Cannot open " + path);
    return {std::istreambuf_iterator<char>(file), {}};
}
}
