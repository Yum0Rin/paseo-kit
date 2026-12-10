import { beepWavBase64 } from "../shared/audio";

type AudioClient = { playAudio(source: { base64: string; mimeType: string }): Promise<unknown> } | null;

let api: AudioClient = null;

export function bindAudioClient(client: AudioClient) {
  api = client;
}

export { beepWavBase64 } from "../shared/audio";

const TONE: Record<string, [number, number]> = {
  one: [880, 170],
  two: [1046, 110],
  low: [523, 200],
};

let lastPlayedAt = 0;

export async function ding(kind: keyof typeof TONE = "one"): Promise<boolean> {
  if (!api) return false;
  if (Date.now() - lastPlayedAt < 8_000) return false;
  lastPlayedAt = Date.now();
  const [freq, ms] = TONE[kind] ?? TONE.one;
  try {
    const base64 = beepWavBase64(freq, ms);
    if (kind === "two") {
      await api.playAudio({ base64, mimeType: "audio/wav" });
      await api.playAudio({ base64: beepWavBase64(freq * 1.26, ms), mimeType: "audio/wav" });
    } else {
      await api.playAudio({ base64, mimeType: "audio/wav" });
    }
    return true;
  } catch {
    return false;
  }
}

export function __setCooldown(ms: number) {
  lastPlayedAt = Date.now() - ms;
}
