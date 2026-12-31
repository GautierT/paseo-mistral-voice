import {
  type PluginSurfaceProps,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import {
  clearApiKeyRpc,
  DEFAULT_CONTEXT_BIAS,
  MAX_CONTEXT_BIAS_ITEMS,
  MISTRAL_MODELS,
  type MistralModelId,
  mistralVoiceSettings,
  parseContextBias,
  setApiKeyRpc,
  statusRpc,
  testConnectionRpc,
} from "../shared/contracts";

export function MistralVoiceSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const queryClient = useQueryClient();
  const settings = useSettings(mistralVoiceSettings);
  const fetchStatus = useRpc(statusRpc);
  const callSetApiKey = useRpc(setApiKeyRpc);
  const callClearApiKey = useRpc(clearApiKeyRpc);
  const callTestConnection = useRpc(testConnectionRpc);

  const statusQuery = useQuery({
    queryKey: ["mistral-voice", "status"],
    queryFn: () => fetchStatus({}),
    refetchInterval: 15_000,
  });

  const [biasDraft, setBiasDraft] = useState<string | null>(null);
  const [langDraft, setLangDraft] = useState<string | null>(null);
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [feedback, setFeedback] = useState<{ tone: "good" | "bad"; text: string } | null>(null);

  const apiKeyInputRef = useRef<SettingsInputHandle>(null);
  const langInputRef = useRef<SettingsInputHandle>(null);

  useEffect(() => {
    if (settings.status === "ready") {
      if (biasDraft === null) setBiasDraft(settings.values.contextBias);
      if (langDraft === null) setLangDraft(settings.values.language);
    }
  }, [settings, biasDraft, langDraft]);

  const setKeyMutation = useMutation({
    mutationFn: (apiKey: string) => callSetApiKey({ apiKey }),
    onSuccess: async () => {
      setApiKeyDraft("");
      apiKeyInputRef.current?.replaceText("");
      setFeedback({ tone: "good", text: "Clé API Mistral enregistrée (0600 côté daemon)." });
      await queryClient.invalidateQueries({ queryKey: ["mistral-voice", "status"] });
    },
    onError: (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      setFeedback({ tone: "bad", text: `Erreur clé API : ${msg}` });
    },
  });

  const clearKeyMutation = useMutation({
    mutationFn: () => callClearApiKey({}),
    onSuccess: async () => {
      setFeedback({ tone: "good", text: "Clé API supprimée et config dictée restaurée." });
      await queryClient.invalidateQueries({ queryKey: ["mistral-voice", "status"] });
    },
  });

  const testMutation = useMutation({
    mutationFn: () => callTestConnection({}),
    onSuccess: async (res) => {
      setFeedback({
        tone: res.ok ? "good" : "bad",
        text: res.ok ? `Test Mistral réussi : ${res.message}` : `Échec test : ${res.message}`,
      });
      await queryClient.invalidateQueries({ queryKey: ["mistral-voice", "status"] });
    },
    onError: (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      setFeedback({ tone: "bad", text: `Erreur test : ${msg}` });
    },
  });

  const parsedBias = useMemo(
    () => parseContextBias(biasDraft ?? (settings.status === "ready" ? settings.values.contextBias : "")),
    [biasDraft, settings],
  );

  const overLimit = parsedBias.length > MAX_CONTEXT_BIAS_ITEMS;
  const biasDirty =
    settings.status === "ready" && biasDraft !== null && biasDraft !== settings.values.contextBias;
  const langDirty =
    settings.status === "ready" && langDraft !== null && langDraft.trim() !== settings.values.language;

  const styles = useMemo(
    () => ({
      container: {
        gap: layout.compact ? 16 : 20,
      },
      statusText: {
        color: theme.colors.foreground,
        fontSize: theme.fontSize?.base ?? 14,
      },
      mutedText: {
        color: theme.colors.foregroundMuted,
        fontSize: theme.fontSize?.sm ?? 12,
      },
      feedbackBox: {
        padding: 12,
        borderRadius: 8,
        borderWidth: 1,
      },
      textArea: {
        minHeight: layout.compact ? 220 : 260,
        padding: 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        color: theme.colors.foreground,
        fontSize: theme.fontSize?.code ?? 13,
        textAlignVertical: "top" as const,
      },
      buttonRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
        marginTop: 10,
      },
      primaryBtn: {
        paddingHorizontal: 14,
        paddingVertical: 9,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      primaryBtnText: {
        color: theme.colors.accentForeground,
        fontSize: theme.fontSize?.sm ?? 13,
        fontWeight: "600" as const,
      },
      secondaryBtn: {
        paddingHorizontal: 14,
        paddingVertical: 9,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      secondaryBtnText: {
        color: theme.colors.foreground,
        fontSize: theme.fontSize?.sm ?? 13,
      },
      disabledBtn: {
        opacity: 0.45,
      },
    }),
    [theme, layout.compact],
  );

  if (settings.status === "loading") {
    return (
      <View style={styles.container}>
        <Text style={styles.mutedText}>Chargement des réglages Mistral Voice…</Text>
      </View>
    );
  }

  if (settings.status !== "ready") {
    return (
      <View style={styles.container}>
        <SettingsSection title="Erreur de configuration">
          <SettingsCard>
            <SettingsRow
              label="Réglages invalides"
              error={settings.error}
              hint="Réinitialisez pour revenir aux valeurs par défaut."
            />
            <SettingsAction
              label="Réinitialiser"
              actionLabel="Rétablir les défauts"
              onPress={() => void settings.reset()}
            />
          </SettingsCard>
        </SettingsSection>
      </View>
    );
  }

  const values = settings.values;
  const status = statusQuery.data;

  const saveField = async (patch: Partial<typeof values>, successMessage?: string) => {
    const ok = await settings.save({ ...values, ...patch }, settings.revision);
    if (ok) {
      if (successMessage) setFeedback({ tone: "good", text: successMessage });
      await queryClient.invalidateQueries({ queryKey: ["mistral-voice", "status"] });
    } else if (settings.saveError) {
      setFeedback({ tone: "bad", text: settings.saveError });
    }
  };

  const statusSummary = !status
    ? "Lecture du statut…"
    : status.managingDictation
      ? `Actif sur ${status.baseUrl} · ${status.activeBiasCount} termes context_bias`
      : !status.hasApiKey
        ? "En attente d'une clé API Mistral"
        : "Passerelle désactivée (dictée Paseo sur votre config précédente)";

  return (
    <View style={styles.container}>
      {feedback ? (
        <View
          style={[
            styles.feedbackBox,
            {
              borderColor:
                feedback.tone === "good" ? theme.colors.statusSuccess : theme.colors.statusDanger,
              backgroundColor: theme.colors.surface1,
            },
          ]}
        >
          <Text
            style={{
              color:
                feedback.tone === "good" ? theme.colors.statusSuccess : theme.colors.statusDanger,
              fontSize: theme.fontSize?.sm ?? 13,
            }}
          >
            {feedback.text}
          </Text>
        </View>
      ) : null}

      <SettingsSection title="Statut">
        <SettingsCard>
          <SettingsRow
            label="Passerelle Mistral"
            hint={statusSummary}
            error={status?.lastError ?? settings.saveError}
          >
            {status?.lastDurationMs !== null && status?.lastDurationMs !== undefined ? (
              <Text style={styles.mutedText}>
                Dernière transcription : {status.lastDurationMs} ms
              </Text>
            ) : null}
          </SettingsRow>
          <SettingsAction
            label="Test en direct"
            hint="Envoie 1s d'audio test avec le modèle et le context_bias actifs"
            actionLabel={testMutation.isPending ? "Test en cours…" : "Tester Mistral"}
            disabled={testMutation.isPending || !status?.hasApiKey}
            onPress={() => testMutation.mutate()}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Dictée Voxtral">
        <SettingsCard>
          <SettingsSwitch
            label="Activer la passerelle Mistral"
            hint="Dirige la dictée Paseo vers le proxy local avec context_bias (restaure la config précédente si désactivé)"
            value={values.enabled}
            disabled={settings.saving}
            onValueChange={(enabled) =>
              void saveField(
                { enabled },
                enabled ? "Passerelle activée." : "Passerelle désactivée (config restaurée).",
              )
            }
          />
          <SettingsSwitch
            label="Tolérance dictée côté LLM"
            hint="Ajoute une consigne courte aux agents pour tolérer les homophones et coquilles phonétiques de dictée"
            value={values.dictationPromptHint}
            disabled={settings.saving}
            onValueChange={(dictationPromptHint) =>
              void saveField(
                { dictationPromptHint },
                dictationPromptHint
                  ? "Tolérance dictée activée pour les prochaines sessions agent."
                  : "Tolérance dictée désactivée.",
              )
            }
          />
          <SettingsSelect<MistralModelId>
            label="Modèle Voxtral"
            hint="voxtral-small-transcribe-3-1 offre la meilleure précision multilingue/franglais"
            value={values.model}
            options={MISTRAL_MODELS}
            disabled={settings.saving}
            onValueChange={(model) => void saveField({ model }, `Modèle passé sur ${model}.`)}
          />
          <SettingsInput
            ref={langInputRef}
            label="Langue (optionnel)"
            hint="Laisser vide pour la détection auto (recommandé en franglais), ou saisir fr / en"
            initialValue={values.language}
            placeholder="auto (ex. fr)"
            disabled={settings.saving}
            onChangeText={(text) => setLangDraft(text)}
          />
          {langDirty ? (
            <SettingsAction
              label="Appliquer la langue"
              actionLabel={settings.saving ? "Enregistrement…" : "Enregistrer"}
              disabled={settings.saving}
              onPress={() =>
                void saveField(
                  { language: (langDraft ?? "").trim() },
                  "Langue enregistrée.",
                )
              }
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Vocabulaire métier (context_bias)">
        <SettingsCard>
          <SettingsRow
            label={`Termes actifs : ${Math.min(parsedBias.length, MAX_CONTEXT_BIAS_ITEMS)} / ${MAX_CONTEXT_BIAS_ITEMS}`}
            hint="Un mot ou expression par ligne (ou séparés par des virgules). Les lignes commençant par # sont ignorées."
            error={
              overLimit
                ? `${parsedBias.length} termes détectés : seuls les ${MAX_CONTEXT_BIAS_ITEMS} premiers seront envoyés à Mistral.`
                : null
            }
          >
            <View style={{ marginTop: 8 }}>
              <TextInput
                multiline
                value={biasDraft ?? values.contextBias}
                onChangeText={setBiasDraft}
                placeholder="Paseo&#10;worktree&#10;TypeScript&#10;OpenAPI"
                placeholderTextColor={theme.colors.foregroundMuted}
                autoCapitalize="none"
                autoCorrect={false}
                style={styles.textArea}
              />
              <View style={styles.buttonRow}>
                <Pressable
                  accessibilityRole="button"
                  disabled={!biasDirty || settings.saving}
                  onPress={() =>
                    void saveField(
                      { contextBias: biasDraft ?? values.contextBias },
                      `Vocabulaire enregistré (${Math.min(parsedBias.length, MAX_CONTEXT_BIAS_ITEMS)} termes actifs).`,
                    )
                  }
                  style={[
                    styles.primaryBtn,
                    (!biasDirty || settings.saving) && styles.disabledBtn,
                  ]}
                >
                  <Text style={styles.primaryBtnText}>
                    {settings.saving ? "Enregistrement…" : "Enregistrer le vocabulaire"}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={settings.saving}
                  onPress={() => {
                    setBiasDraft(DEFAULT_CONTEXT_BIAS);
                    void saveField(
                      { contextBias: DEFAULT_CONTEXT_BIAS },
                      "Liste par défaut rétablie.",
                    );
                  }}
                  style={[styles.secondaryBtn, settings.saving && styles.disabledBtn]}
                >
                  <Text style={styles.secondaryBtnText}>Rétablir par défaut</Text>
                </Pressable>
              </View>
            </View>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Clé API Mistral">
        <SettingsCard>
          <SettingsInput
            ref={apiKeyInputRef}
            label="Clé API"
            hint={
              status?.hasApiKey
                ? "Une clé est enregistrée en 0600 côté daemon (jamais réaffichée)."
                : "Aucune clé enregistrée."
            }
            placeholder={status?.hasApiKey ? "Saisir une nouvelle clé pour remplacer" : "Clé Mistral…"}
            secureTextEntry
            disabled={setKeyMutation.isPending}
            onChangeText={setApiKeyDraft}
          />
          <SettingsAction
            label="Enregistrer la clé"
            actionLabel={setKeyMutation.isPending ? "Enregistrement…" : "Enregistrer"}
            disabled={setKeyMutation.isPending || apiKeyDraft.trim().length === 0}
            onPress={() => setKeyMutation.mutate(apiKeyDraft.trim())}
          />
          {status?.hasApiKey ? (
            <SettingsAction
              label="Supprimer la clé"
              hint="Efface la clé stockée et restaure la config dictée précédente"
              actionLabel={clearKeyMutation.isPending ? "Suppression…" : "Supprimer"}
              disabled={clearKeyMutation.isPending}
              onPress={() => clearKeyMutation.mutate()}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
