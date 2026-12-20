#include "CANService_GSUSB.h"
#include "ECUService_BAM.h"
#include "E39BookELoader.h"
#include "E78BookELoader.h"
#include "E92BookELoader.h"
#include <algorithm>
#include <array>
#include <emscripten/bind.h>
#include <emscripten.h>
#include <stdexcept>

using namespace EmbeddedIOServices;
using namespace emscripten;

namespace {
val LoadBookEKernel(std::string type, ICommunicationService *transport, val password, val input, val waitForEcho)
{
    const auto passwordBytes = convertJSArrayToNumberVector<uint8_t>(password);
    const auto kernel = convertJSArrayToNumberVector<uint8_t>(input);
    if (passwordBytes.size() != 8)
        throw std::invalid_argument("BAM password must contain eight bytes");
    std::array<uint8_t, 8> key{};
    std::copy(passwordBytes.begin(), passwordBytes.end(), key.begin());
    for (size_t i = 0; i < key.size(); i += 2)
        if ((key[i] == 0 && key[i+1] == 0) || (key[i] == 255 && key[i+1] == 255))
            throw std::invalid_argument("BAM password halfwords must not be 0000 or FFFF");

    uint32_t address, sblSize, capacity;
    if (type == "E39") {
        address = E39SblAddress; sblSize = sizeof(E39TinySbl); capacity = E39SblKernelCapacity;
    } else if (type == "E78") {
        address = E78SblAddress; sblSize = sizeof(E78TinySbl); capacity = E78SblKernelCapacity;
    } else if (type == "E92" || type == "GPEC2A") {
        address = 0x4000F000; sblSize = sizeof(E92TinySbl); capacity = 0x10000;
    } else {
        throw std::invalid_argument("Unsupported Book E recovery ECU");
    }
    if (kernel.empty() || kernel.size() > capacity)
        throw std::invalid_argument("Book E recovery kernel exceeds RAM capacity");

    CANService_GSUSB can(transport, false);
    ECUService_BAM::Options options;
    options.vle = true;
    ECUService_BAM bam(can, [transport, waitForEcho](uint32_t ms) {
        // The 1 ms delays are the ROM/SBL echo wait loop. Wake as soon as
        // an ECU frame arrives instead of paying a browser timer tick per frame.
        if (ms == 1) waitForEcho(ms).await();
        else emscripten_sleep(ms);
        if (!transport->Ready()) throw std::runtime_error("CANable transport interrupted during BAM recovery");
    }, options, key, address, sblSize);

    // The ECU's verified echo advances the loader. The gs_usb transmit echo
    // is only a queue completion notification and never substitutes for it.
    const auto result = bam.LoadBookEKernel(kernel.size(), [&](size_t offset, uint8_t *dest, size_t count) {
        std::copy_n(kernel.data() + offset, count, dest);
    });
    val out = val::object();
    out.set("complete", result.complete);
    out.set("sblLoaded", result.sblLoaded);
    out.set("restartUpload", result.restartUpload);
    out.set("frames", result.frames);
    out.set("sblEchoedFrames", result.echoed);
    out.set("failure", bam.Failure());
    return out;
}
}

EMSCRIPTEN_BINDINGS(BAMRecovery)
{
    function("LoadBookEKernel", &LoadBookEKernel, allow_raw_pointers());
}
