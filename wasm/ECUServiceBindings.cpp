#include "ECUService_E78.h"
#include "ECUService_E38.h"
#include "ECUService_E39.h"
#include "ECUService_E67.h"
#include "ECUService_E92.h"
#include "WebCommunicationService.h"
#include "UDS.h"
#include "flash_stream.h"
#include <stdexcept>
#include <emscripten/bind.h>
#include <emscripten.h>
#include <algorithm>
#include <memory>

using namespace EmbeddedIOServices;
using namespace emscripten;

namespace {
val Bytes(const uint8_t *data, size_t length)
{
    return val(typed_memory_view(length, data)).call<val>("slice");
}

val Response(const UDSResponse &response)
{
    val result = val::object();
    result.set("status", static_cast<int>(response.status));
    result.set("code", response.negativeResponseCode);
    result.set("payload", Bytes(response.payload.data(), response.payload.size()));
    return result;
}

std::unique_ptr<IECUService> CreateECUService(int type, ICommunicationService *service)
{
    const auto delay = [](uint32_t ms) { emscripten_sleep(ms); };
    switch(type) {
        case 1: return std::make_unique<ECUService_E38>(service, delay);
        case 2: return std::make_unique<ECUService_E78>(service, delay);
        case 4: return std::make_unique<ECUService_E39>(service, delay);
        case 5: return std::make_unique<ECUService_E67>(service, delay);
        case 3: return std::make_unique<ECUService_E92>(service, delay);
        default: return std::make_unique<ECUService_GMCAN>(service, delay);
    }
}

// Browser adaptation is shared by every IECUService implementation.
struct Args {
    val params;
    template<class T> T number(const char *key, T fallback = 0, bool required = true) {
        auto v = params[key];
        if(v.isUndefined()) { if(required) throw std::invalid_argument(key); return fallback; }
        return v.as<T>();
    }
    bool boolean(const char *key, bool fallback = false) { return number<bool>(key, fallback, false); }
    std::vector<uint8_t> bytes(const char *key, bool required = true) {
        auto v = params[key];
        if(v.isUndefined()) { if(required) throw std::invalid_argument(key); return {}; }
        return convertJSArrayToNumberVector<uint8_t>(v);
    }
    std::vector<uint16_t> identifiers() { return convertJSArrayToNumberVector<uint16_t>(params["identifiers"]); }
};

class WebECUService
{
    std::unique_ptr<IECUService> _ecu;
    ICommunicationService *_service;
    UDS _uds;
    UDS _transfer;
public:
    WebECUService(int type, ICommunicationService *service, uint32_t timeout, uint32_t transferTimeout, uint32_t pendingTimeout)
        : _ecu(CreateECUService(type, service)), _service(service),
          _uds(service, [](uint32_t ms) { emscripten_sleep(ms); }, timeout, pendingTimeout),
          _transfer(service, [](uint32_t ms) { emscripten_sleep(ms); }, transferTimeout, pendingTimeout) {}

    int Connect() { return _ecu->Connect(); }
    int Disconnect() { return _ecu->Disconnect(); }
    int SuppressBroadcastMessages(bool suppress) { return _ecu->SuppressBroadcastMessages(suppress); }
    val QueryInformation()
    {
        ECUInformation info{};
        val result = val::object();
        result.set("errorCode", static_cast<int>(_ecu->QueryInformation(&info)));
        result.set("ECUVin", Bytes(info.ECUVin, sizeof(info.ECUVin)));
        return result;
    }
    int IncreaseCommunicationSpeed() { return _ecu->IncreaseCommunicationSpeed(); }
    int DecreaseCommunicationSpeed() { return _ecu->DecreaseCommunicationSpeed(); }
    int UnlockECU() { return _ecu->UnlockECU(); }
    val EnableProgrammingMode() { bool ready = false; val result = val::object(); result.set("errorCode", int(_ecu->EnableProgrammingMode(ready))); result.set("kernelReady", ready); return result; }
    val ProbeKernel() { val result = val::object(); result.set("errorCode", 0); result.set("running", _uds.ProbeKernel()); return result; }
    int ExecuteMemory(uint32_t address) { return _ecu->ExecuteMemory(address); }
    int ResetECU() { return _ecu->ResetECU(); }
    val ReadMemory(uint32_t address, uint32_t length)
    {
        std::vector<uint8_t> bytes(length);
        val result = val::object();
        result.set("errorCode", static_cast<int>(_ecu->ReadMemory(address, bytes.data(), length)));
        result.set("data", Bytes(bytes.data(), bytes.size()));
        return result;
    }
    val WriteMemoryBytes(uint32_t address, val input)
    {
        const auto bytes = convertJSArrayToNumberVector<uint8_t>(input);
        if(bytes.empty()) return val(static_cast<int>(_ecu->WriteMemory(address, bytes.data(), 0)));
        // Bound stock-loader bursts without changing the library's loader code.
        size_t end = bytes.size();
        ECUServiceErrorCode error = ECU_SERVICE_ERROR_NONE;
        while(end && error == ECU_SERVICE_ERROR_NONE) {
            const size_t offset = (end - 1) / 432U * 432U;
            error = _ecu->WriteMemory(address + offset, bytes.data() + offset, end - offset);
            end = offset;
        }
        return val(static_cast<int>(error));
    }
    val FlashBlock(uint8_t id, uint32_t address, val input) {
        const auto bytes = convertJSArrayToNumberVector<uint8_t>(input);
        size_t offset = 0;
        FlashStreamOptions options{};
        options.blockId = id; options.address = address; options.length = bytes.size();
        const auto start = emscripten_get_now();
        auto result = flashStream(_transfer, *_service, options,
            [&](uint8_t *dest, size_t length) { std::copy_n(bytes.data() + offset, length, dest); offset += length; },
            [](uint32_t ms) { emscripten_sleep(ms); },
            []() { return int64_t(emscripten_get_now() * 1000); }, []() {});
        val out = Response(result.response);
        out.set("bytes", result.bytes); out.set("transfers", result.transfers);
        out.set("durationMs", emscripten_get_now() - start);
        return out;
    }
    val CallUDS(std::string method, val params) {
        Args a{params};
        auto &uds = _uds;
        if (method == "Request") return Response(uds.Request(a.number<uint8_t>("service"), a.bytes("payload", false), a.boolean("expectResponse", true)));
        if (method == "DiagnosticSessionControl") return Response(uds.DiagnosticSessionControl(a.number<uint8_t>("session"), a.boolean("suppressPositiveResponse")));
        if (method == "ECUReset") return Response(uds.ECUReset(a.number<uint8_t>("resetType"), a.boolean("suppressPositiveResponse")));
        if (method == "ClearDiagnosticInformation") return Response(uds.ClearDiagnosticInformation(a.number<uint32_t>("dtcGroup", 0xFFFFFF, false)));
        if (method == "ReadDTCInformation") return Response(uds.ReadDTCInformation(a.number<uint8_t>("subFunction"), a.bytes("parameters", false)));
        if (method == "ReadDataByIdentifier") return Response(uds.ReadDataByIdentifier(a.identifiers()));
        if (method == "ReadMemoryByAddress") return Response(uds.ReadMemoryByAddress(a.number<uint64_t>("address"), a.number<uint64_t>("size"), a.number<uint8_t>("addressLength", 4, false), a.number<uint8_t>("sizeLength", 4, false)));
        if (method == "ReadScalingDataByIdentifier") return Response(uds.ReadScalingDataByIdentifier(a.number<uint16_t>("identifier")));
        if (method == "SecurityAccessRequestSeed") return Response(uds.SecurityAccessRequestSeed(a.number<uint8_t>("level"), a.bytes("parameters", false)));
        if (method == "SecurityAccessSendKey") return Response(uds.SecurityAccessSendKey(a.number<uint8_t>("level"), a.bytes("key")));
        if (method == "CommunicationControl") return Response(uds.CommunicationControl(a.number<uint8_t>("controlType"), a.number<uint8_t>("communicationType"), a.bytes("nodeIdentification", false), a.boolean("suppressPositiveResponse")));
        if (method == "Authentication") return Response(uds.Authentication(a.number<uint8_t>("subFunction"), a.bytes("parameters", false), a.boolean("suppressPositiveResponse")));
        if (method == "ReadDataByPeriodicIdentifier") return Response(uds.ReadDataByPeriodicIdentifier(a.number<uint8_t>("transmissionMode"), a.bytes("identifiers")));
        if (method == "DynamicallyDefineDataIdentifier") return Response(uds.DynamicallyDefineDataIdentifier(a.number<uint8_t>("subFunction"), a.bytes("definition")));
        if (method == "TesterPresent") return Response(uds.TesterPresent(a.boolean("suppressPositiveResponse")));
        if (method == "AccessTimingParameter") return Response(uds.AccessTimingParameter(a.number<uint8_t>("subFunction"), a.bytes("parameters", false)));
        if (method == "SecuredDataTransmission") return Response(uds.SecuredDataTransmission(a.bytes("data")));
        if (method == "ControlDTCSetting") return Response(uds.ControlDTCSetting(a.number<uint8_t>("settingType"), a.bytes("optionRecord", false), a.boolean("suppressPositiveResponse")));
        if (method == "ResponseOnEvent") return Response(uds.ResponseOnEvent(a.number<uint8_t>("eventType"), a.bytes("eventWindow", false), a.boolean("suppressPositiveResponse")));
        if (method == "LinkControl") return Response(uds.LinkControl(a.number<uint8_t>("controlType"), a.bytes("parameters", false), a.boolean("suppressPositiveResponse")));
        if (method == "WriteDataByIdentifier") return Response(uds.WriteDataByIdentifier(a.number<uint16_t>("identifier"), a.bytes("data")));
        if (method == "InputOutputControlByIdentifier") return Response(uds.InputOutputControlByIdentifier(a.number<uint16_t>("identifier"), a.number<uint8_t>("controlParameter"), a.bytes("controlState", false)));
        if (method == "RoutineControl") return Response(uds.RoutineControl(a.number<uint8_t>("routineType"), a.number<uint16_t>("routineIdentifier"), a.bytes("optionRecord", false)));
        if (method == "QueueEraseFlashBlock") return Response(uds.QueueEraseFlashBlock(a.number<uint8_t>("blockId")));
        if (method == "RequestDownload") return Response(uds.RequestDownload(a.number<uint64_t>("address"), a.number<uint64_t>("size"), a.number<uint8_t>("dataFormatIdentifier", 0x10, false), a.number<uint8_t>("addressLength", 4, false), a.number<uint8_t>("sizeLength", 4, false)));
        if (method == "RequestUpload") return Response(uds.RequestUpload(a.number<uint64_t>("address"), a.number<uint64_t>("size"), a.number<uint8_t>("dataFormatIdentifier", 0x10, false), a.number<uint8_t>("addressLength", 4, false), a.number<uint8_t>("sizeLength", 4, false)));
        if (method == "TransferData") return Response(uds.TransferData(a.number<uint8_t>("blockSequenceCounter"), a.bytes("data", false)));
        if (method == "RequestTransferExit") return Response(uds.RequestTransferExit(a.bytes("parameters", false)));
        if (method == "RequestFileTransfer") return Response(uds.RequestFileTransfer(a.number<uint8_t>("modeOfOperation"), a.bytes("parameters")));
        if (method == "WriteMemoryByAddress") return Response(uds.WriteMemoryByAddress(a.number<uint64_t>("address"), a.bytes("data"), a.number<uint8_t>("addressLength", 4, false), a.number<uint8_t>("sizeLength", 4, false)));
        if(method == "GetFlashBlockMap") return GetFlashBlockMap();
        val result = Response(UDSResponse{});
        if(method == "UsesLZ4Compression") result.set("value", uds.UsesLZ4Compression());
        else if(method == "MaximumBlockLength") result.set("value", uds.MaximumBlockLength());
        else throw std::invalid_argument("Unknown UDS method");
        return result;
    }
    val Request(uint8_t command, val input)
    {
        return Response(_uds.Request(command, convertJSArrayToNumberVector<uint8_t>(input)));
    }
    val GetFlashBlockMap()
    {
        std::vector<UDSFlashBlock> blocks;
        val result = Response(_uds.GetFlashBlockMap(blocks));
        val list = val::array();
        for(const auto &block : blocks) {
            val item = val::object();
            item.set("id", block.id); item.set("address", block.address); item.set("length", block.length);
            item.set("sha256", Bytes(block.sha256.data(), block.sha256.size()));
            list.call<void>("push", item);
        }
        result.set("blocks", list);
        return result;
    }
    val EraseFlashBlock(uint8_t id, uint32_t timeout)
    {
        // The library returns the queue acknowledgement. Also wait for the
        // kernel's streamed completion before starting this editor's download.
        int status = -1;
        const auto callback = _service->RegisterReceiveCallBack(
            [&](ICommunicationService*, const void *data, size_t length) -> size_t {
                const auto *bytes = static_cast<const uint8_t*>(data);
                if(length == 6 && bytes[0] == 0x71 && bytes[1] == 1 && bytes[2] == 0xFF && bytes[3] == 1 && bytes[4] == id)
                    status = bytes[5];
                return 0; // Let UDS consume its initial acknowledgement too.
            });
        UDSResponse response = _uds.QueueEraseFlashBlock(id);
        const double deadline = emscripten_get_now() + timeout;
        while(response.Ok() && status < 2 && emscripten_get_now() < deadline) emscripten_sleep(1);
        _service->UnRegisterReceiveCallBack(callback);
        if(response.Ok() && status < 2) response.status = UDSStatus::Timeout;
        else if(response.Ok() && status != 2) response = {UDSStatus::NegativeResponse, 0x72};
        return Response(response);
    }
    val RequestDownload(uint32_t address, uint32_t length)
    {
        val result = Response(_transfer.RequestDownload(address, length, 0));
        result.set("maximumBlockLength", _transfer.MaximumBlockLength());
        return result;
    }
    val TransferData(uint8_t sequence, val input)
    {
        const auto data = convertJSArrayToNumberVector<uint8_t>(input);
        auto response = _transfer.TransferData(sequence, data);
        if(response.Ok() && (response.payload.size() != 1 || response.payload[0] != sequence))
            response.status = UDSStatus::InvalidArgument;
        return Response(response);
    }
    val RequestTransferExit() { return Response(_transfer.RequestTransferExit()); }
};
}

// Embind's wrappers also wait on any suspended call. Receive must stay synchronous
// while the ECU call is sleeping, so ingress uses a plain exported C function.
extern "C" EMSCRIPTEN_KEEPALIVE size_t ECUReceive(uintptr_t service, const uint8_t *data, size_t length)
{
    return reinterpret_cast<ICommunicationService*>(service)->Receive(data, length);
}

EMSCRIPTEN_BINDINGS(ECUServices)
{
    class_<ICommunicationService>("ICommunicationService");
    class_<WebCommunicationService, base<ICommunicationService>>("WebCommunicationService").constructor<val>();
    function("CommunicationServiceAddress", +[](ICommunicationService *service) {
        return reinterpret_cast<uintptr_t>(service);
    }, allow_raw_pointers());
    class_<WebECUService>("ECUService")
        .constructor(+[](int type, ICommunicationService *service, uint32_t timeout, uint32_t transferTimeout, uint32_t pendingTimeout) {
            return new WebECUService(type, service, timeout, transferTimeout, pendingTimeout);
        }, allow_raw_pointers())
        .function("ProbeKernel", &WebECUService::ProbeKernel)
        .function("FlashBlock", &WebECUService::FlashBlock)
        .function("CallUDS", &WebECUService::CallUDS)
        .function("Connect", &WebECUService::Connect)
        .function("Disconnect", &WebECUService::Disconnect)
        .function("SuppressBroadcastMessages", &WebECUService::SuppressBroadcastMessages)
        .function("QueryInformation", &WebECUService::QueryInformation)
        .function("IncreaseCommunicationSpeed", &WebECUService::IncreaseCommunicationSpeed)
        .function("DecreaseCommunicationSpeed", &WebECUService::DecreaseCommunicationSpeed)
        .function("UnlockECU", &WebECUService::UnlockECU)
        .function("EnableProgrammingMode", &WebECUService::EnableProgrammingMode)
        .function("ReadMemory", &WebECUService::ReadMemory)
        .function("WriteMemory", &WebECUService::WriteMemoryBytes)
        .function("ExecuteMemory", &WebECUService::ExecuteMemory)
        .function("ResetECU", &WebECUService::ResetECU)
        .function("Request", &WebECUService::Request)
        .function("GetFlashBlockMap", &WebECUService::GetFlashBlockMap)
        .function("EraseFlashBlock", &WebECUService::EraseFlashBlock)
        .function("RequestDownload", &WebECUService::RequestDownload)
        .function("TransferData", &WebECUService::TransferData)
        .function("RequestTransferExit", &WebECUService::RequestTransferExit);
}
