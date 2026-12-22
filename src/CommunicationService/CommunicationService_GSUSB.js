import ICommunicationService from './ICommunicationService.js'
import { loadEmbeddedIOServices } from './CommunicationService_WebAssembly.js'
import { createGSUSBService, gsUsbFilter, gsUsbBitTiming } from '../../libs/EmbeddedIOServices/HardwareAbstractions/GSUSB/Web/WebGSUSBService.js'

export { gsUsbFilter }
export async function bitTiming(constraints, bitRate, options) {
    return gsUsbBitTiming(await loadEmbeddedIOServices(), constraints, bitRate, options)
}
export default createGSUSBService(ICommunicationService, loadEmbeddedIOServices)
