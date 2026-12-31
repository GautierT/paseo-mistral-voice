import type { PluginClientContext, PluginSurfaceProps } from "@getpaseo/plugin/client";
import { MistralVoiceSettingsScreen } from "./client/settings-screen";
import { messages } from "./client/translations";

export default function contribute(client: PluginClientContext) {
  function SettingsComponent(props: PluginSurfaceProps) {
    return <MistralVoiceSettingsScreen {...props} playAudio={client.playAudio} />;
  }

  const stopSettings = client.addSettingsScreen({
    id: "main",
    title: messages.message("plugin.title"),
    icon: "Mic",
    Component: SettingsComponent,
  });

  const stopCommand = client.addCommandCenterItem({
    id: "open-mistral-voice-settings",
    title: messages.message("command.openSettings"),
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
