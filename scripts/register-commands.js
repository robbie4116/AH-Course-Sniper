// Registers the slash commands for every server the bot is in (global commands).
// Run again after changing src/commands.js.
import { REST, Routes } from 'discord.js';
import { loadConfig } from '../src/config.js';
import { commands } from '../src/commands.js';

const config = loadConfig();
const rest = new REST().setToken(config.discordToken);

await rest.put(Routes.applicationCommands(config.clientId), { body: commands });
console.log(`Registered ${commands.length} global commands (every server the bot is in).`);

// Earlier versions registered the commands in one server only. Remove those so
// that server doesn't show every command twice.
if (config.homeGuildId) {
  await rest.put(Routes.applicationGuildCommands(config.clientId, config.homeGuildId), { body: [] });
  console.log(`Cleared old server-only commands in ${config.homeGuildId}.`);
}
