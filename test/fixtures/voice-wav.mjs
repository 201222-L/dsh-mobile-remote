// 语音输入：测试用规范 WAV 构造器（16 kHz / 单声道 / PCM16）。
// 只用于隔离单测，不落盘、不进产品代码。

/**
 * 构造一段规范 16 kHz 单声道 PCM16 WAV。
 * @param {number} sampleCount PCM16 样本数（每样本 2 字节）。
 * @returns {Buffer}
 */
export function canonicalWav(sampleCount = 3200) {
	const count = Math.max(0, Math.floor(sampleCount));
	const data = Buffer.alloc(count * 2);
	const out = Buffer.alloc(44 + data.length);
	out.write('RIFF', 0, 'ascii');
	out.writeUInt32LE(out.length - 8, 4);
	out.write('WAVE', 8, 'ascii');
	out.write('fmt ', 12, 'ascii');
	out.writeUInt32LE(16, 16);
	out.writeUInt16LE(1, 20); // PCM
	out.writeUInt16LE(1, 22); // mono
	out.writeUInt32LE(16000, 24);
	out.writeUInt32LE(32000, 28);
	out.writeUInt16LE(2, 32);
	out.writeUInt16LE(16, 34);
	out.write('data', 36, 'ascii');
	out.writeUInt32LE(data.length, 40);
	data.copy(out, 44);
	return out;
}

/**
 * 构造指定秒数的规范 WAV。
 * @param {number} seconds 时长（秒）。
 * @returns {Buffer}
 */
export function wavOfSeconds(seconds) {
	return canonicalWav(Math.round(seconds * 16000));
}
