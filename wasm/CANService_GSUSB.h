#pragma once
#include "ICANService.h"
#include <cstring>
#include <map>

namespace EmbeddedIOServices {
class CANService_GSUSB final : public ICANService {
    ICommunicationService *_transport;
    communication_receive_callback_id_t _callback;
    uint32_t _nextEcho = 0;
    bool _trackCompletions;
    std::map<uint32_t, can_send_completion_callback_t> _completions;

public:
    explicit CANService_GSUSB(ICommunicationService *transport, bool trackCompletions = true)
        : _transport(transport), _trackCompletions(trackCompletions) {
        _callback = transport->RegisterReceiveCallBack([this](auto *, const void *data, size_t length) -> size_t {
            if (length < 20) return 0;
            auto bytes = static_cast<const uint8_t *>(data);
            uint32_t echo, id;
            std::memcpy(&echo, bytes, sizeof(echo));
            std::memcpy(&id, bytes + 4, sizeof(id));
            if (bytes[9] != 0 || bytes[8] > 8) return 20;
            if (echo != 0xFFFFFFFFU) {
                auto it = _completions.find(echo);
                if (it != _completions.end()) {
                    auto completion = std::move(it->second);
                    _completions.erase(it);
                    completion();
                }
            } else if (!(id & 0x60000000U) && !(bytes[10] & 2)) {
                CANData_t frame{};
                std::memcpy(frame.Data, bytes + 12, bytes[8]);
                Receive({id & 0x1FFFFFFFU, 0}, frame, bytes[8]);
            }
            return 20;
        });
    }

    ~CANService_GSUSB() override { _transport->UnRegisterReceiveCallBack(_callback); }
    bool Ready() override { return _transport->Ready(); }

    void Send(CANIdentifier_t id, CANData_t data, uint8_t length,
              can_send_completion_callback_t completion = nullptr) override {
        if (id.CANBusNumber != 0 || length > 8) return;
        uint32_t echo = _nextEcho++;
        if (_nextEcho == 0xFFFFFFFFU) _nextEcho = 0;
        uint32_t identifier = id.CANIdentifier | (id.CANIdentifier > 0x7FF ? 0x80000000U : 0);
        uint8_t frame[20]{};
        std::memcpy(frame, &echo, sizeof(echo));
        std::memcpy(frame + 4, &identifier, sizeof(identifier));
        frame[8] = length;
        std::memcpy(frame + 12, data.Data, length);
        if (_trackCompletions && completion) _completions.emplace(echo, std::move(completion));
        _transport->Send(frame, sizeof(frame));
    }
};
}
