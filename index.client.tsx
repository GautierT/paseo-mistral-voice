import type { PluginClientContext } from "@getpaseo/plugin/client";
import { MistralVoiceSettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  const stopSettings = client.addSettingsScreen({
    id: "main",
    title: "Mistral Voice",
    icon: "Mic",
    Component: MistralVoiceSettingsScreen,
  });

  const stopCommand = client.addCommandCenterItem({
    id: "open-mistral-voice-settings",
    title: "Open Mistral Voice settings",
    icon: "Mic",
    context: "global",
    onSelect({ openSettings }) {
      openSettings("main");
    },
  });

  return () => {
    stopCommand();
    stopSettings();
  };
}
