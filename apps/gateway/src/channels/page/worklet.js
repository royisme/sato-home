// AudioWorklet: microphone frames as PCM16 mono 16 kHz, 20 ms per frame.
class Pcm16Capture extends AudioWorkletProcessor {
	constructor() {
		super();
		this.targetRate = 16000;
		this.ratio = sampleRate / this.targetRate;
		this.buf = new Float32Array(16384);
		this.len = 0;
		this.pos = 0;
		this.out = new Int16Array(320);
		this.outLen = 0;
	}

	process(inputs) {
		const input = inputs[0] && inputs[0][0];
		if (!input) return true;
		if (this.len + input.length > this.buf.length) {
			const consumed = Math.floor(this.pos);
			this.buf.copyWithin(0, consumed, this.len);
			this.len -= consumed;
			this.pos -= consumed;
		}
		this.buf.set(input, this.len);
		this.len += input.length;
		while (this.pos < this.len) {
			const i0 = Math.floor(this.pos);
			const i1 = Math.min(i0 + 1, this.len - 1);
			const frac = this.pos - i0;
			const value = this.buf[i0] * (1 - frac) + this.buf[i1] * frac;
			this.out[this.outLen++] = Math.max(-32768, Math.min(32767, Math.round(value * 32768)));
			this.pos += this.ratio;
			if (this.outLen === this.out.length) {
				const frame = this.out.slice();
				this.port.postMessage(frame.buffer, [frame.buffer]);
				this.outLen = 0;
			}
		}
		return true;
	}
}

registerProcessor("pcm16-capture", Pcm16Capture);
