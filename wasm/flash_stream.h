#pragma once
#include "UDS.h"
#include <cstddef>
#include <functional>
#include <string>

struct FlashStreamOptions {
    uint8_t blockId;
    uint32_t address;
    uint32_t length;
    size_t maximumMessageLength = 4095;
};
struct FlashStreamResult {
    UDSResponse response;
    std::string stage;
    std::string transportError;
    uint32_t bytes = 0;
    uint32_t transfers = 0;
    uint32_t retries = 0;
    bool compressed = false;
    bool eraseCompleted = false;
};
// A single owner drives UDS/ISO-TP. TCP reception runs independently in ESP-IDF,
// providing the next binary chunk while CAN and the ECU's flash writer work.
// The reader must return exactly the requested bytes or throw on a short body.
FlashStreamResult flashStream(UDS &uds,
    EmbeddedIOServices::ICommunicationService &transport,
    const FlashStreamOptions &options,
    const std::function<void(uint8_t *, size_t)> &read,
    const std::function<void(uint32_t)> &delay,
    const std::function<int64_t()> &now,
    const std::function<void()> &checkTransport,
    const std::function<bool()> &recoverInitialFlowControlTimeout = {});
