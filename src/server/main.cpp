#include "server.hpp"

int main(int argc, char** argv) {
    return ipkvm::run_server(argc > 1 ? argv[1] : ".");
}
