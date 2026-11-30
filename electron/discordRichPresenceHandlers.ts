import { configManager } from './configManager';
import {
  clearDiscordRichPresence,
  configureDiscordRichPresence,
  updateDiscordRichPresence,
} from './discordRichPresence';
import { handleContract } from './ipc/handle';

export function registerDiscordRichPresenceHandlers(): void {
  handleContract('getDiscordRichPresenceSettings', async () => {
    const settings = configManager.getDiscordRichPresenceSettings();
    configureDiscordRichPresence(settings);
    return settings;
  });

  handleContract('setDiscordRichPresenceSettings', async ([settings]) => {
    // The contract's schemas drop any field they do not name.
    await configManager.setDiscordRichPresenceSettings(settings);
    configureDiscordRichPresence(settings);
    return { success: true };
  });

  handleContract('setDiscordRichPresenceActivity', async ([value]) => {
    updateDiscordRichPresence(value);
    return { success: true };
  });

  handleContract('clearDiscordRichPresence', async () => {
    clearDiscordRichPresence();
    return { success: true };
  });
}
