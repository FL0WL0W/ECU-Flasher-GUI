#include "CANService_SLCAN.h"
#include "CommunicationService_ISOTP.h"
#include "WebCommunicationService.h"
#include "WebTimerService.h"
#include <emscripten/bind.h>
#include <cstring>
#include <map>

using namespace EmbeddedIOServices;
using namespace emscripten;

namespace {
class CANService_GSUSB final : public ICANService {
    ICommunicationService *_transport;
    communication_receive_callback_id_t _callback;
    uint32_t _nextEcho = 0;
    std::map<uint32_t, can_send_completion_callback_t> _completions;

public:
    explicit CANService_GSUSB(ICommunicationService *transport) : _transport(transport) {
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
        if (completion) _completions.emplace(echo, std::move(completion));
        _transport->Send(frame, sizeof(frame));
    }
};
}

EMSCRIPTEN_BINDINGS(EmbeddedIO)
{
    class_<ICommunicationService>("ICommunicationService")
        .function("Ready", &ICommunicationService::Ready)
        .function("Send", optional_override([](ICommunicationService& service, val bytes) {
            const auto data = convertJSArrayToNumberVector<uint8_t>(bytes);
            service.Send(data.data(), data.size());
        }))
        .function("Receive", optional_override([](ICommunicationService& service, val bytes) {
            const auto data = convertJSArrayToNumberVector<uint8_t>(bytes);
            return service.Receive(data.data(), data.size());
        }))
        .function("RegisterReceiveCallBack", optional_override([](ICommunicationService& service, val callback) {
            return service.RegisterReceiveCallBack([callback](ICommunicationService*, const void *data, size_t length) {
                return callback(val(typed_memory_view(length, static_cast<const uint8_t*>(data)))).as<size_t>();
            });
        }))
        .function("UnRegisterReceiveCallBack", &ICommunicationService::UnRegisterReceiveCallBack);

    class_<WebCommunicationService, base<ICommunicationService>>("WebCommunicationService")
        .constructor<val>();

    class_<WebTimerService>("WebTimerService")
        .constructor<>()
        .function("GetTick", &WebTimerService::GetTick)
        .function("GetTicksPerSecond", &WebTimerService::GetTicksPerSecond);

    class_<ICANService>("ICANService")
        .function("Ready", &ICANService::Ready)
        .function("GetISOTPService", optional_override([](ICANService& service, uint32_t listenId,
            uint32_t transmitId, WebTimerService *timer) {
            auto endpoint = service.GetISOTPService({listenId & 0x1FFFFFFFU, 0}, {transmitId & 0x1FFFFFFFU, 0}, timer);
            if (dynamic_cast<CANService_GSUSB*>(&service)) {
                // Older candleLight firmware has a small shared CAN/USB frame pool.
                auto isotp = static_cast<CommunicationService_ISOTP*>(endpoint);
                isotp->SetReceiveFlowControl(16);
                isotp->SetReceiveDuplicateTolerance(true);
            }
            return endpoint;
        }), allow_raw_pointers(), return_value_policy::reference());
    class_<CANService_SLCAN, base<ICANService>>("CANService_SLCAN")
        .constructor(+[](ICommunicationService *service) { return new CANService_SLCAN(service); }, allow_raw_pointers())
        .function("Initialize", &CANService_SLCAN::Initialize);
    class_<CANService_GSUSB, base<ICANService>>("CANService_GSUSB")
        .constructor(+[](ICommunicationService *service) { return new CANService_GSUSB(service); }, allow_raw_pointers());
}
