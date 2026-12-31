# paseo-mistral-voice

A [Paseo](https://paseo.sh) (`>=0.23.0`) plugin that routes dictation and hands-free Voice Mode (STT + TTS) to **Mistral Voxtral** through an authenticated local loopback gateway (`127.0.0.1/mistral-voice/v1`), unlocking Mistral's **`context_bias`** vocabulary (up to 100 custom words/phrases) and **Voxtral TTS** voices across desktop, web, iOS, and Android.

## Why a gateway plugin?

- Paseo's built-in OpenAI-compatible STT sends OpenAI's `prompt` field, which Mistral's `/v1/audio/transcriptions` silently ignores. This plugin injects repeated `context_bias` form fields so domain terms, acronyms, and project jargon are transcribed accurately.
- Mistral's `/v1/audio/speech` returns JSON `{ audio_data: "<base64>" }` (and outputs 32-bit float samples for `pcm`). This plugin requests 24 kHz 16-bit WAV, extracts the raw PCM16 payload, and streams `audio/pcm;rate=24000` cleanly to Paseo's Voice Mode TTS.

## Features

- **Voxtral STT (`voxtral-small-transcribe-3-1`, `voxtral-mini-transcribe-3-1`, `voxtral-mini-latest`)** for both Dictation and optional Voice Mode listening.
- **Editable `context_bias` vocabulary** (up to 100 entries, `#` comment lines supported, multi-device conflict detection) from **Settings → Plugins → Mistral Voice**.
- **Voxtral TTS (`voxtral-mini-tts-3-1`)** for Voice Mode speaking, with live Mistral voice catalog and one-tap voice preview.
- **Adaptive timeouts & lossless restore**: scales STT timeout with audio upload size (`30s + 10s/MB`, up to 4 min) without retry amplification; snapshots your raw speech config (`OpenAI`, `Groq`, local Whisper, or built-in local) in `0600` storage and restores it cleanly when disabled or removed.
- **Usage & cost tracking**: atomic local monthly and all-time counter of transcribed minutes and estimated USD cost.
- **Opt-in LLM dictation tolerance**: optionally appends a short hint via `agent.open.before` while dictation is active.
- **Bilingual UI (EN / FR)** automatically synced with Paseo's app language.

## Installation

From Paseo (**Settings → Host → Plugins → Add plugin**) or via CLI (requires Paseo `>=0.23.0`):

```bash
paseo plugin install github:GautierT/paseo-mistral-voice
```

Then open **Settings → Host → Plugins → Mistral Voice**, paste your Mistral API key, and tap **Test Mistral**. (On first run, if Paseo dictation was already configured for `api.mistral.ai`, your key is imported automatically.)

> Note: Paseo keeps `plugin-data/` across uninstalls. Click **Remove key** in plugin settings before uninstalling if you want the stored key removed from disk.

## Development & Tests

```bash
npm install
npm run typecheck
npm test
paseo plugin install /absolute/path/to/paseo-mistral-voice
paseo plugin reload mistral-voice
paseo plugin logs mistral-voice
```

## License

MIT
