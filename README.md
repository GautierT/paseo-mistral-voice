# paseo-mistral-voice

Plugin [Paseo](https://paseo.sh) qui route la dictée vocale vers **Mistral Voxtral** (`voxtral-small-transcribe-3-1`, `voxtral-mini-transcribe-3-1`, `voxtral-mini-latest`) via un proxy HTTP loopback (`127.0.0.1`) afin d'injecter un vocabulaire métier **`context_bias`** (jusqu'à 100 termes) éditable depuis l'app Paseo (desktop & mobile).

## Fonctionnalités

- **Passerelle OpenAI → Mistral locale (`127.0.0.1`)** : authentifiée par token Bearer dédié (`0600`), compatible avec la dictée native Paseo sur Desktop, Web, iOS et Android.
- **Vocabulaire métier `context_bias`** : jusqu'à 100 mots ou expressions envoyés sur chaque requête Mistral (`/v1/audio/transcriptions`), modifiables en direct dans **Settings → Plugins → Mistral Voice**.
- **Tolérance dictée côté LLM (optionnel)** : injecte une courte consigne via `agent.open.before` (`appendSystemPrompt`) pour que les agents tolèrent les homophones et coquilles phonétiques.
- **Clés isolées côté daemon** : clé API Mistral, token loopback et snapshot de config précédente stockés uniquement en `0600` dans `~/.paseo/plugin-data/mistral-voice/` (jamais exposés aux clients ni versionnés).
- **Restauration automatique** : désactiver ou supprimer le plugin restaure la configuration de dictée Paseo précédente.

## Installation (sur le host daemon)

```bash
npm install
npm run typecheck
paseo plugin install /chemin/absolu/vers/paseo-mistral-voice
paseo plugin ls
```

Ou depuis GitHub :

```bash
paseo plugin install github:GautierT/paseo-mistral-voice
```

## Développement

```bash
npm run typecheck
paseo plugin reload mistral-voice
paseo plugin logs mistral-voice
```
