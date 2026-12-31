# paseo-mistral-voice

A [Paseo](https://paseo.sh) plugin that routes dictation and hands-free Voice Mode (STT + TTS) to **Mistral Voxtral** through an authenticated local loopback gateway (`127.0.0.1`), unlocking Mistral's **`context_bias`** vocabulary (up to 100 custom words/phrases) and **Voxtral TTS** voices across desktop, web, iOS, and Android.

## Why a gateway plugin?

- Paseo's built-in OpenAI-compatible STT sends OpenAI's `prompt` field, which Mistral's `/v1/audio/transcriptions` silently ignores. This plugin injects repeated `context_bias` form fields so domain terms, acronyms, and project jargon are transcribed accurately.
- Mistral's `/v1/audio/speech` returns JSON `{ audio_data: "<base64>" }` instead of raw binary PCM. This plugin decodes it on the fly and streams `audio/pcm;rate=24000` straight into Paseo's Voice Mode TTS.

## Features

- **Voxtral STT (`voxtral-small-transcribe-3-1`, `voxtral-mini-transcribe-3-1`, `voxtral-mini-latest`)** for both Dictation and optional Voice Mode listening.
- **Editable `context_bias` vocabulary** (up to 100 entries, `#` comment lines supported) from **Settings → Plugins → Mistral Voice** on desktop and mobile.
- **Voxtral TTS (`voxtral-mini-tts-3-1`)** for Voice Mode speaking, with live Mistral voice catalog and one-tap voice preview.
- **Resilient upstream calls**: 15-second request timeout with automatic retry on transient network / `429` / `5xx` errors.
- **Usage & cost tracking**: local monthly and all-time counter of transcribed minutes and estimated USD cost.
- **Optional LLM dictation tolerance**: appends a short hint via `agent.open.before` so agents tolerate minor transcription slips.
- **Bilingual UI (EN / FR)** automatically synced with Paseo's app language.
- **Daemon-only secrets & clean restore**: API key and loopback Bearer token stay in `0600` files under `~/.paseo/plugin-data/mistral-voice/`; disabling or removing the plugin restores your previous speech settings.

## Installation

From Paseo (**Settings → Host → Plugins → Add plugin**) or via CLI:

```bash
paseo plugin install github:GautierT/paseo-mistral-voice
```

Then open **Settings → Host → Plugins → Mistral Voice**, paste your Mistral API key, and tap **Test Mistral**. (If Paseo dictation was already configured for `api.mistral.ai`, your key is imported automatically.)

## Development

```bash
npm install
npm run typecheck
paseo plugin install /absolute/path/to/paseo-mistral-voice
paseo plugin reload mistral-voice
paseo plugin logs mistral-voice
```

## License

MIT
