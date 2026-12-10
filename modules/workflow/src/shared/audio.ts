const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function base64FromBytes(bytes: Uint8Array): string {
  let output = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    const value = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
    output += ALPHABET[(value >> 18) & 63];
    output += ALPHABET[(value >> 12) & 63];
    output += b === undefined ? "=" : ALPHABET[(value >> 6) & 63];
    output += c === undefined ? "=" : ALPHABET[value & 63];
  }
  return output;
}

export function beepWavBase64(freq = 880, ms = 170, rate = 8000, vol = 0.22): string {
  const samples = Math.max(1, Math.round((rate * ms) / 1000));
  const dataSize = samples * 2;
  const buffer = new Uint8Array(44 + dataSize);
  const view = new DataView(buffer.buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) buffer[offset + i] = text.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  ascii(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, dataSize, true);
  for (let i = 0; i < samples; i++) {
    const fade = Math.min(1, (samples - i) / (samples * 0.25), i / (samples * 0.08) + 0.2);
    const value = Math.sin((2 * Math.PI * freq * i) / rate) * vol * fade;
    view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, value)) * 32767, true);
  }
  return base64FromBytes(buffer);
}
