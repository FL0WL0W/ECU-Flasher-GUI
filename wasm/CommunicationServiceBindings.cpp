#include "CANService_SLCAN.h"
#include "CANService_GSUSB.h"
#include "CommunicationService_ISOTP.h"
#include "WebCommunicationService.h"
#include "WebTimerService.h"
#include <emscripten/bind.h>

using namespace EmbeddedIOServices;
using namespace emscripten;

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
                // Match the Linux gs_usb driver's ten outstanding transmit frames.
                isotp->SetTransmitWindow(10);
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
