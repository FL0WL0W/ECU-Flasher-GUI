#include "flash_stream.h"
#include <algorithm>
#include <exception>
#include <vector>

namespace {
struct CallbackGuard {
    EmbeddedIOServices::ICommunicationService &transport;
    EmbeddedIOServices::communication_receive_callback_id_t id;
    ~CallbackGuard() { transport.UnRegisterReceiveCallBack(id); }
};
}
FlashStreamResult flashStream(UDS &uds,
    EmbeddedIOServices::ICommunicationService &transport,
    const FlashStreamOptions &options,
    const std::function<void(uint8_t *, size_t)> &read,
    const std::function<void(uint32_t)> &delay,
    const std::function<int64_t()> &now,
    const std::function<void()> &checkTransport,
    const std::function<bool()> &recoverInitialFlowControlTimeout) {
    FlashStreamResult result;
    if (!options.length || options.length % 8 || options.address % 8 || options.length > 0x100000 ||
        uint64_t(options.address) + options.length > (uint64_t(1) << 32)) {
        result.stage = "validate block";
        result.response.status = UDSStatus::InvalidArgument;
        return result;
    }
    bool eraseFailed = false;
    auto observer = transport.RegisterReceiveCallBack(
        [&](auto *, const void *data, size_t length) -> size_t {
            auto *p = static_cast<const uint8_t *>(data);
            if (length == 6 && p[0] == 0x71 && p[1] == 1 && p[2] == 0xff && p[3] == 1 && p[4] == options.blockId) {
                if (p[5] == 2) result.eraseCompleted = true;
                if (p[5] >= 3) eraseFailed = true;
            }
            return 0; // Observe updates without consuming the request's acknowledgment.
        });
    CallbackGuard guard{transport, observer};
    auto request = [&](const std::function<UDSResponse()> &send, bool retryTimeout) {
        const int64_t deadline = now() + 60000000;
        unsigned timeouts = 0;
        for (;;) {
            auto response = send();
            try { checkTransport(); }
            catch (const std::exception &error) {
                if (!eraseFailed && retryTimeout && timeouts < 2 && now() < deadline &&
                    recoverInitialFlowControlTimeout && recoverInitialFlowControlTimeout()) {
                    ++timeouts;
                    ++result.retries;
                    continue;
                }
                result.transportError = error.what();
                return UDSResponse{UDSStatus::Timeout};
            }
            if (eraseFailed) return UDSResponse{UDSStatus::NegativeResponse, 0x72};
            const bool retry = (response.status == UDSStatus::NegativeResponse && response.negativeResponseCode == 0x21) ||
                (retryTimeout && response.status == UDSStatus::Timeout && ++timeouts <= 2);
            if (!retry || now() >= deadline) return response;
            ++result.retries;
            delay(1); // Pump CAN as well as yielding; do not discard erase updates.
            try { checkTransport(); }
            catch (const std::exception &error) {
                result.transportError = error.what();
                return UDSResponse{UDSStatus::Timeout};
            }
        }
    };
    result.stage = "queue erase";
    result.response = request([&] { return uds.QueueEraseFlashBlock(options.blockId); }, false);
    if (!result.response.Ok()) return result;
    // QueueEraseFlashBlock validates the record; status 0/1 is enough to proceed.
    result.stage = "request download";
    result.response = request([&] { return uds.RequestDownload(options.address, options.length); }, true);
    if (!result.response.Ok()) return result;
    const size_t negotiated = uds.MaximumBlockLength();
    const size_t maximum = std::min(negotiated, options.maximumMessageLength);
    result.compressed = uds.UsesLZ4Compression();
    if (maximum < 40 || negotiated > 4095 || maximum > 4095) {
        result.response = {UDSStatus::InvalidArgument};
        return result;
    }
    // Limit message size to both the kernel's negotiated maximum and the
    // adapter's transmit capacity. Allow for worst-case LZ4 expansion.
    const size_t overhead = result.compressed ? 4 : 2;
    size_t chunkSize = std::min(size_t(4000), ((maximum - overhead) / 8) * 8);
    if (result.compressed)
        while (chunkSize && chunkSize + chunkSize / 255 + 20 > maximum) chunkSize -= 8;
    if (!chunkSize) {
        result.response = {UDSStatus::InvalidArgument};
        return result;
    }
    std::vector<uint8_t> buffer(chunkSize);
    uint8_t sequence = 1;
    result.stage = "transfer data";
    while (result.bytes < options.length) {
        const size_t count = std::min(chunkSize, size_t(options.length - result.bytes));
        read(buffer.data(), count);
        result.response = request([&] { return uds.TransferData(sequence, buffer.data(), count); }, true);
        if (!result.response.Ok()) return result;
        if (result.response.payload.size() != 1 || result.response.payload[0] != sequence) {
            result.response.status = UDSStatus::InvalidArgument;
            return result;
        }
        result.bytes += count;
        ++result.transfers;
        ++sequence;
        // 0x76 acknowledges enqueueing, not writing. Send the next chunk now,
        // while the preceding chunk is being programmed on the ECU.
    }
    result.stage = "finish writes";
    result.response = request([&] { return uds.RequestTransferExit(); }, true);
    if (result.response.Ok()) result.stage = "complete";
    return result;
}
