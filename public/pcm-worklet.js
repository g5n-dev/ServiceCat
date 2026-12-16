// A bounded 20 ms frame. The transferable buffer is consumed by WebSocket.send().
class PCMInput extends AudioWorkletProcessor {
  constructor() {
    super()
    this.block = new Int16Array(Math.round(sampleRate / 50))
    this.pos = 0
  }
  process(inputs) {
    const channel = inputs[0]?.[0]
    if (channel)
      for (let i = 0; i < channel.length; i++) {
        this.block[this.pos++] = Math.min(32767, Math.max(-32768, channel[i] * 32768))
        if (this.pos === this.block.length) {
          const length = this.pos
          this.port.postMessage(this.block.buffer, [this.block.buffer])
          this.block = new Int16Array(length)
          this.pos = 0
        }
      }
    return true
  }
}
registerProcessor('servicecat-pcm', PCMInput)
