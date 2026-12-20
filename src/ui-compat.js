// JavascriptUI uses this convenience setter, as in EFIGenieEditor.
if (!Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'class')) {
    Object.defineProperty(HTMLElement.prototype, 'class', {
        configurable: true,
        set(value) { this.classList.add(...value.split(/\s+/).filter(Boolean)) }
    })
}
