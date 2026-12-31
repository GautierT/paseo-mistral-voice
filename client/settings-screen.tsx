import {
  type PluginClientContext,
  type PluginSurfaceProps,
  useRpc,
  useSettings,
  useTranslation,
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
  FALLBACK_TTS_VOICES,
  listTtsVoicesRpc,
  MAX_CONTEXT_BIAS_ITEMS,
  MISTRAL_MODELS,
  MISTRAL_TTS_MODELS,
  type MistralModelId,
  type MistralTtsModelId,
  mistralVoiceSettings,
  parseContextBias,
  previewTtsRpc,
  resetUsageRpc,
  setApiKeyRpc,
  statusRpc,
  testConnectionRpc,
} from "../shared/contracts";
import { messages } from "./translations";

export interface MistralVoiceSettingsProps extends PluginSurfaceProps {
  playAudio?: PluginClientContext["playAudio"];
}

type FeedbackSection = "status" | "stt" | "voiceMode" | "bias" | "key";
type SectionFeedback = { section: FeedbackSection; tone: "good" | "bad"; text: string } | null;
type VersionedDraft = { text: string; baseRevision: string };

function formatMinutes(seconds: number): string {
  return (seconds / 60).toFixed(1);
}

function formatUsd(usd: number): string {
  return usd < 0.01 && usd > 0 ? usd.toFixed(4) : usd.toFixed(2);
}

export function MistralVoiceSettingsScreen({ theme, layout, playAudio }: MistralVoiceSettingsProps) {
  const { t, locale } = useTranslation(messages);
  const queryClient = useQueryClient();
  const settings = useSettings(mistralVoiceSettings);
  const fetchStatus = useRpc(statusRpc);
  const callSetApiKey = useRpc(setApiKeyRpc);
  const callClearApiKey = useRpc(clearApiKeyRpc);
  const callTestConnection = useRpc(testConnectionRpc);
  const callResetUsage = useRpc(resetUsageRpc);
  const fetchTtsVoices = useRpc(listTtsVoicesRpc);
  const callPreviewTts = useRpc(previewTtsRpc);

  const statusQuery = useQuery({
    queryKey: ["mistral-voice", "status"],
    queryFn: () => fetchStatus({}),
    refetchInterval: 15_000,
  });

  const voicesQuery = useQuery({
    queryKey: ["mistral-voice", "tts-voices"],
    queryFn: () => fetchTtsVoices({}),
    enabled: Boolean(statusQuery.data?.hasApiKey),
    staleTime: 10 * 60_000,
  });

  const [biasDraft, setBiasDraft] = useState<VersionedDraft | null>(null);
  const [langDraft, setLangDraft] = useState<VersionedDraft | null>(null);
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [feedback, setFeedback] = useState<SectionFeedback>(null);

  const apiKeyInputRef = useRef<SettingsInputHandle>(null);
  const langInputRef = useRef<SettingsInputHandle>(null);

  useEffect(() => {
    if (settings.status !== "ready") return;
    setBiasDraft((prev) => {
      if (prev === null) {
        return { text: settings.values.contextBias, baseRevision: settings.revision };
      }
      // If user hasn't modified the draft, keep tracking remote updates cleanly.
      if (prev.text === settings.values.contextBias && prev.baseRevision !== settings.revision) {
        return { text: settings.values.contextBias, baseRevision: settings.revision };
      }
      return prev;
    });
    setLangDraft((prev) => {
      if (prev === null) {
        return { text: settings.values.language, baseRevision: settings.revision };
      }
      if (prev.text.trim() === settings.values.language && prev.baseRevision !== settings.revision) {
        return { text: settings.values.language, baseRevision: settings.revision };
      }
      return prev;
    });
  }, [settings]);

  const setKeyMutation = useMutation({
    mutationFn: (apiKey: string) => callSetApiKey({ apiKey }),
    onSuccess: async () => {
      setApiKeyDraft("");
      apiKeyInputRef.current?.replaceText("");
      setFeedback({ section: "key", tone: "good", text: t("key.savedMsg") });
      await queryClient.invalidateQueries({ queryKey: ["mistral-voice"] });
    },
    onError: (err: unknown) => {
      const error = err instanceof Error ? err.message : String(err);
      setFeedback({ section: "key", tone: "bad", text: t("key.saveFail", { error }) });
    },
  });

  const clearKeyMutation = useMutation({
    mutationFn: () => callClearApiKey({}),
    onSuccess: async () => {
      setFeedback({ section: "key", tone: "good", text: t("key.clearedMsg") });
      await queryClient.invalidateQueries({ queryKey: ["mistral-voice"] });
    },
  });

  const testMutation = useMutation({
    mutationFn: () => callTestConnection({}),
    onSuccess: async (res) => {
      setFeedback({
        section: "status",
        tone: res.ok ? "good" : "bad",
        text: res.ok
          ? t("status.testOk", { message: res.message })
          : t("status.testFail", { message: res.message }),
      });
      await queryClient.invalidateQueries({ queryKey: ["mistral-voice", "status"] });
    },
    onError: (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      setFeedback({ section: "status", tone: "bad", text: t("status.testFail", { message }) });
    },
  });

  const resetUsageMutation = useMutation({
    mutationFn: () => callResetUsage({}),
    onSuccess: async () => {
      setFeedback({ section: "status", tone: "good", text: t("status.resetUsageDone") });
      await queryClient.invalidateQueries({ queryKey: ["mistral-voice", "status"] });
    },
  });

  const previewMutation = useMutation({
    mutationFn: (voiceId: string) => callPreviewTts({ voiceId, locale }),
    onSuccess: async (res) => {
      if (typeof playAudio === "function") {
        await playAudio({ base64: res.base64, mimeType: res.mimeType });
        setFeedback({
          section: "voiceMode",
          tone: "good",
          text: t("voiceMode.previewOk", { ms: String(res.durationMs) }),
        });
      } else {
        setFeedback({
          section: "voiceMode",
          tone: "good",
          text: t("voiceMode.previewNoAudio", { ms: String(res.durationMs) }),
        });
      }
    },
    onError: (err: unknown) => {
      const error = err instanceof Error ? err.message : String(err);
      setFeedback({ section: "voiceMode", tone: "bad", text: t("voiceMode.previewFail", { error }) });
    },
  });

  const parsedBias = useMemo(
    () =>
      parseContextBias(
        biasDraft?.text ?? (settings.status === "ready" ? settings.values.contextBias : ""),
      ),
    [biasDraft, settings],
  );

  const voiceOptions = useMemo(() => {
    const live = voicesQuery.data?.voices;
    if (live && live.length > 0) {
      const sorted = [...live].sort((a, b) => {
        const langA = a.languages[0] ?? "zz";
        const langB = b.languages[0] ?? "zz";
        if (langA !== langB) return langA.localeCompare(langB);
        return a.name.localeCompare(b.name);
      });
      return sorted.map((v) => ({
        value: v.id,
        label: `${v.name} (${[v.languages.join("/"), v.gender].filter(Boolean).join(" · ")})`,
      }));
    }
    return FALLBACK_TTS_VOICES.map((v) => ({ value: v.id, label: v.label }));
  }, [voicesQuery.data]);

  const overLimit = parsedBias.length > MAX_CONTEXT_BIAS_ITEMS;
  const biasDirty =
    settings.status === "ready" &&
    biasDraft !== null &&
    biasDraft.text !== settings.values.contextBias;
  const biasHasConflict =
    settings.status === "ready" &&
    biasDirty &&
    biasDraft !== null &&
    biasDraft.baseRevision !== settings.revision;
  const langDirty =
    settings.status === "ready" &&
    langDraft !== null &&
    langDraft.text.trim() !== settings.values.language;

  const styles = useMemo(
    () => ({
      container: {
        gap: layout.compact ? 16 : 20,
      },
      mutedText: {
        color: theme.colors.foregroundMuted,
        fontSize: theme.fontSize?.sm ?? 12,
      },
      feedbackBox: {
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        marginTop: 8,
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

  const renderSectionFeedback = (section: FeedbackSection) => {
    if (!feedback || feedback.section !== section) return null;
    const color =
      feedback.tone === "good" ? theme.colors.statusSuccess : theme.colors.statusDanger;
    return (
      <View
        style={[
          styles.feedbackBox,
          { borderColor: color, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <Text style={{ color, fontSize: theme.fontSize?.sm ?? 13 }}>{feedback.text}</Text>
      </View>
    );
  };

  if (settings.status === "loading") {
    return (
      <View style={styles.container}>
        <Text style={styles.mutedText}>{t("loading")}</Text>
      </View>
    );
  }

  if (settings.status !== "ready") {
    return (
      <View style={styles.container}>
        <SettingsSection title={t("invalid.section")}>
          <SettingsCard>
            <SettingsRow
              label={t("invalid.label")}
              error={settings.error}
              hint={t("invalid.hint")}
            />
            <SettingsAction
              label={t("invalid.actionLabel")}
              actionLabel={t("invalid.actionBtn")}
              onPress={() => void settings.reset()}
            />
          </SettingsCard>
        </SettingsSection>
      </View>
    );
  }

  const values = settings.values;
  const status = statusQuery.data;

  const saveField = async (
    section: FeedbackSection,
    patch: Partial<typeof values>,
    successMessage?: string,
    revisionOverride?: string,
  ): Promise<boolean> => {
    const rev = revisionOverride ?? settings.revision;
    const ok = await settings.save({ ...values, ...patch }, rev);
    if (ok) {
      if (successMessage) setFeedback({ section, tone: "good", text: successMessage });
      await queryClient.invalidateQueries({ queryKey: ["mistral-voice", "status"] });
    } else if (settings.saveError) {
      setFeedback({ section, tone: "bad", text: settings.saveError });
    }
    return ok;
  };

  const routedSites: string[] = [];
  if (status?.managingDictation) routedSites.push("Dictation STT");
  if (status?.managingVoiceModeStt) routedSites.push("Voice STT");
  if (status?.managingVoiceModeTts) routedSites.push("Voice TTS");

  const statusSummary = !status
    ? t("status.reading")
    : routedSites.length > 0
      ? t("status.activeSummary", {
          baseUrl: status.baseUrl ?? "127.0.0.1",
          count: status.activeBiasCount,
        })
      : !status.hasApiKey
        ? t("status.noKey")
        : t("status.disabled");

  const usage = status?.usage;

  return (
    <View style={styles.container}>
      <SettingsSection title={t("status.section")}>
        <SettingsCard>
          <SettingsRow
            label={t("status.gatewayLabel")}
            hint={statusSummary}
            error={status?.lastError ?? settings.saveError}
          >
            <View style={{ gap: 2 }}>
              {routedSites.length > 0 ? (
                <Text style={styles.mutedText}>
                  {t("status.sitesActive", { sites: routedSites.join(" · ") })}
                </Text>
              ) : null}
              {status?.lastDurationMs !== null && status?.lastDurationMs !== undefined ? (
                <Text style={styles.mutedText}>
                  {t("status.lastLatency", { ms: String(status.lastDurationMs) })}
                </Text>
              ) : null}
            </View>
          </SettingsRow>
          {usage ? (
            <SettingsRow
              label={t("status.usageLabel", { month: usage.month })}
              hint={t("status.usageHint", {
                minutes: formatMinutes(usage.monthAudioSeconds),
                requests: String(usage.monthRequests),
                usd: formatUsd(usage.monthEstimatedUsd),
                totalMinutes: formatMinutes(usage.totalAudioSeconds),
                totalUsd: formatUsd(usage.totalEstimatedUsd),
              })}
            >
              {usage.monthTtsRequests > 0 ? (
                <Text style={styles.mutedText}>
                  {t("status.usageTts", {
                    requests: String(usage.monthTtsRequests),
                    chars: String(usage.monthTtsChars),
                  })}
                </Text>
              ) : null}
            </SettingsRow>
          ) : null}
          <SettingsAction
            label={t("status.testLabel")}
            hint={t("status.testHint")}
            actionLabel={testMutation.isPending ? t("status.testingBtn") : t("status.testBtn")}
            disabled={testMutation.isPending || !status?.hasApiKey}
            onPress={() => testMutation.mutate()}
          />
          {usage && (usage.totalRequests > 0 || usage.monthTtsRequests > 0) ? (
            <SettingsAction
              label={t("status.resetUsageLabel")}
              actionLabel={t("status.resetUsageBtn")}
              disabled={resetUsageMutation.isPending}
              onPress={() => resetUsageMutation.mutate()}
            />
          ) : null}
        </SettingsCard>
        {renderSectionFeedback("status")}
      </SettingsSection>

      <SettingsSection title={t("stt.section")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("stt.enableLabel")}
            hint={t("stt.enableHint")}
            value={values.enabled}
            disabled={settings.saving}
            onValueChange={(enabled) =>
              void saveField("stt", { enabled }, enabled ? t("stt.enabledMsg") : t("stt.disabledMsg"))
            }
          />
          <SettingsSwitch
            label={t("stt.promptHintLabel")}
            hint={t("stt.promptHintDesc")}
            value={values.dictationPromptHint}
            disabled={settings.saving}
            onValueChange={(dictationPromptHint) =>
              void saveField(
                "stt",
                { dictationPromptHint },
                dictationPromptHint ? t("stt.promptHintOn") : t("stt.promptHintOff"),
              )
            }
          />
          <SettingsSelect<MistralModelId>
            label={t("stt.modelLabel")}
            hint={t("stt.modelHint")}
            value={values.model}
            options={MISTRAL_MODELS.map((m) => ({ value: m.value, label: m.label }))}
            disabled={settings.saving}
            onValueChange={(model) =>
              void saveField("stt", { model }, t("stt.modelSaved", { model }))
            }
          />
          <SettingsInput
            ref={langInputRef}
            label={t("stt.languageLabel")}
            hint={t("stt.languageHint")}
            initialValue={values.language}
            placeholder={t("stt.languagePlaceholder")}
            disabled={settings.saving}
            onChangeText={(text) =>
              setLangDraft((prev) => ({
                text,
                baseRevision: prev?.baseRevision ?? settings.revision,
              }))
            }
          />
          {langDirty ? (
            <SettingsAction
              label={t("stt.languageApplyLabel")}
              actionLabel={settings.saving ? t("common.saving") : t("common.save")}
              disabled={settings.saving}
              onPress={() =>
                void saveField(
                  "stt",
                  { language: (langDraft?.text ?? "").trim() },
                  t("stt.languageSaved"),
                  langDraft?.baseRevision,
                )
              }
            />
          ) : null}
        </SettingsCard>
        {renderSectionFeedback("stt")}
      </SettingsSection>

      <SettingsSection title={t("voiceMode.section")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("voiceMode.sttLabel")}
            hint={t("voiceMode.sttHint")}
            value={values.voiceModeSttEnabled}
            disabled={settings.saving}
            onValueChange={(voiceModeSttEnabled) =>
              void saveField(
                "voiceMode",
                { voiceModeSttEnabled },
                voiceModeSttEnabled ? t("voiceMode.sttOn") : t("voiceMode.sttOff"),
              )
            }
          />
          <SettingsSwitch
            label={t("voiceMode.ttsLabel")}
            hint={t("voiceMode.ttsHint")}
            value={values.voiceModeTtsEnabled}
            disabled={settings.saving}
            onValueChange={(voiceModeTtsEnabled) =>
              void saveField(
                "voiceMode",
                { voiceModeTtsEnabled },
                voiceModeTtsEnabled ? t("voiceMode.ttsOn") : t("voiceMode.ttsOff"),
              )
            }
          />
          <SettingsSelect<MistralTtsModelId>
            label={t("voiceMode.ttsModelLabel")}
            value={values.ttsModel}
            options={MISTRAL_TTS_MODELS}
            disabled={settings.saving}
            onValueChange={(ttsModel) =>
              void saveField(
                "voiceMode",
                { ttsModel },
                t("voiceMode.ttsModelSaved", { model: ttsModel }),
              )
            }
          />
          <SettingsSelect<string>
            label={t("voiceMode.ttsVoiceLabel")}
            hint={t("voiceMode.ttsVoiceHint", { count: voiceOptions.length })}
            value={values.ttsVoiceId}
            options={voiceOptions}
            disabled={settings.saving}
            onValueChange={(ttsVoiceId) =>
              void saveField("voiceMode", { ttsVoiceId }, t("voiceMode.ttsVoiceSaved"))
            }
          />
          <SettingsAction
            label={t("voiceMode.previewLabel")}
            hint={t("voiceMode.previewHint")}
            actionLabel={
              previewMutation.isPending ? t("voiceMode.previewingBtn") : t("voiceMode.previewBtn")
            }
            disabled={previewMutation.isPending || !status?.hasApiKey}
            onPress={() => previewMutation.mutate(values.ttsVoiceId)}
          />
        </SettingsCard>
        {renderSectionFeedback("voiceMode")}
      </SettingsSection>

      <SettingsSection title={t("bias.section")}>
        <SettingsCard>
          <SettingsRow
            label={t("bias.countLabel", {
              active: String(Math.min(parsedBias.length, MAX_CONTEXT_BIAS_ITEMS)),
              max: String(MAX_CONTEXT_BIAS_ITEMS),
            })}
            hint={t("bias.hint")}
            error={
              biasHasConflict
                ? t("bias.conflictMsg")
                : overLimit
                  ? t("bias.overLimit", {
                      total: String(parsedBias.length),
                      max: String(MAX_CONTEXT_BIAS_ITEMS),
                    })
                  : null
            }
          >
            <View style={{ marginTop: 8 }}>
              <TextInput
                multiline
                value={biasDraft?.text ?? values.contextBias}
                onChangeText={(text) =>
                  setBiasDraft((prev) => ({
                    text,
                    baseRevision: prev?.baseRevision ?? settings.revision,
                  }))
                }
                placeholder="Paseo&#10;worktree&#10;TypeScript&#10;OpenAPI"
                placeholderTextColor={theme.colors.foregroundMuted}
                autoCapitalize="none"
                autoCorrect={false}
                style={styles.textArea}
              />
              <View style={styles.buttonRow}>
                <Pressable
                  accessibilityRole="button"
                  disabled={!biasDirty || biasHasConflict || settings.saving}
                  onPress={() =>
                    void saveField(
                      "bias",
                      { contextBias: biasDraft?.text ?? values.contextBias },
                      t("bias.savedMsg", {
                        count: Math.min(parsedBias.length, MAX_CONTEXT_BIAS_ITEMS),
                      }),
                      biasDraft?.baseRevision,
                    )
                  }
                  style={[
                    styles.primaryBtn,
                    (!biasDirty || biasHasConflict || settings.saving) && styles.disabledBtn,
                  ]}
                >
                  <Text style={styles.primaryBtnText}>
                    {settings.saving ? t("bias.savingBtn") : t("bias.saveBtn")}
                  </Text>
                </Pressable>
                {biasHasConflict ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      setBiasDraft({
                        text: values.contextBias,
                        baseRevision: settings.revision,
                      });
                      setFeedback(null);
                    }}
                    style={styles.secondaryBtn}
                  >
                    <Text style={styles.secondaryBtnText}>{t("bias.reloadDraftBtn")}</Text>
                  </Pressable>
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  disabled={settings.saving}
                  onPress={() => {
                    void saveField("bias", { contextBias: DEFAULT_CONTEXT_BIAS }, t("bias.resetMsg")).then(
                      (ok) => {
                        if (ok) {
                          setBiasDraft(null);
                        }
                      },
                    );
                  }}
                  style={[styles.secondaryBtn, settings.saving && styles.disabledBtn]}
                >
                  <Text style={styles.secondaryBtnText}>{t("bias.resetBtn")}</Text>
                </Pressable>
              </View>
            </View>
          </SettingsRow>
        </SettingsCard>
        {renderSectionFeedback("bias")}
      </SettingsSection>

      <SettingsSection title={t("key.section")}>
        <SettingsCard>
          <SettingsInput
            ref={apiKeyInputRef}
            label={t("key.label")}
            hint={status?.hasApiKey ? t("key.savedHint") : t("key.missingHint")}
            placeholder={status?.hasApiKey ? t("key.replacePlaceholder") : t("key.newPlaceholder")}
            secureTextEntry
            disabled={setKeyMutation.isPending}
            onChangeText={setApiKeyDraft}
          />
          <SettingsAction
            label={t("key.saveLabel")}
            actionLabel={setKeyMutation.isPending ? t("key.savingBtn") : t("key.saveBtn")}
            disabled={setKeyMutation.isPending || apiKeyDraft.trim().length === 0}
            onPress={() => setKeyMutation.mutate(apiKeyDraft.trim())}
          />
          {status?.hasApiKey ? (
            <SettingsAction
              label={t("key.clearLabel")}
              hint={t("key.clearHint")}
              actionLabel={clearKeyMutation.isPending ? t("key.clearingBtn") : t("key.clearBtn")}
              disabled={clearKeyMutation.isPending}
              onPress={() => clearKeyMutation.mutate()}
            />
          ) : null}
        </SettingsCard>
        {renderSectionFeedback("key")}
      </SettingsSection>
    </View>
  );
}
