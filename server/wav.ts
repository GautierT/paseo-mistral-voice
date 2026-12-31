export interface ExtractedWavPcm {
  pcm: Buffer;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
}

/**
 * Parses a RIFF/WAVE buffer (skipping any non-fmt/data chunks like LIST or JUNK)
 * and returns the raw 16-bit linear PCM payload alongside its audio parameters.
 */
export function extractPcmFromWav(wav: Buffer): ExtractedWavPcm {
  if (wav.length < 44) {
    throw new Error(`Invalid WAV buffer: too short (${wav.length} bytes).`);
  }
  if (wav.subarray(0, 4).toString("ascii") !== "RIFF" || wav.subarray(8, 12).toString("ascii") !== "WAVE") {
    throw new Error("Invalid WAV buffer: missing RIFF/WAVE header.");
  }

  let audioFormat: number | null = null;
  let channels: number | null = null;
  let sampleRate: number | null = null;
  let bitsPerSample: number | null = null;
  let pcm: Buffer | null = null;

  let offset = 12;
  while (offset + 8 <= wav.length) {
    const chunkId = wav.subarray(offset, offset + 4).toString("ascii");
    const chunkSize = wav.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = Math.min(wav.length, dataStart + chunkSize);

    if (chunkId === "fmt " && chunkSize >= 16 && dataStart + 16 <= wav.length) {
      audioFormat = wav.readUInt16LE(dataStart);
      channels = wav.readUInt16LE(dataStart + 2);
      sampleRate = wav.readUInt32LE(dataStart + 4);
      bitsPerSample = wav.readUInt16LE(dataStart + 14);
    } else if (chunkId === "data") {
      pcm = wav.subarray(dataStart, dataEnd);
    }

    // RIFF chunks are word-aligned (even byte boundary).
    const paddedSize = chunkSize + (chunkSize % 2);
    if (paddedSize === 0 && chunkId !== "data") break;
    offset = dataStart + paddedSize;
  }

  if (audioFormat === null || channels === null || sampleRate === null || bitsPerSample === null) {
    throw new Error("Invalid WAV buffer: missing fmt chunk.");
  }
  if (audioFormat !== 1) {
    throw new Error(`Unsupported WAV audio format: expected PCM (1), got ${audioFormat}.`);
  }
  if (bitsPerSample !== 16) {
    throw new Error(`Unsupported WAV bit depth: expected 16-bit PCM, got ${bitsPerSample}-bit.`);
  }
  if (!pcm) {
    throw new Error("Invalid WAV buffer: missing data chunk.");
  }

  return { pcm, sampleRate, channels, bitsPerSample };
}

export function createTestWav16k(seconds = 1, sampleRate = 16000): Buffer {
  const numSamples = Math.floor(sampleRate * seconds);
  const pcmLen = numSamples * 2;
  const buf = Buffer.alloc(44 + pcmLen);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + pcmLen, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(pcmLen, 40);
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.round(6000 * Math.sin((2 * Math.PI * 440 * i) / sampleRate));
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}
