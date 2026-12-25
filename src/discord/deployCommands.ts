import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REST, Routes, type RESTPostAPIChatInputApplicationCommandsJSONBody } from 'discord.js';
import { loadDeployEnv, loadDotEnvIfPresent, type DeployEnvConfig } from '../config/env.js';
import { BOT_INVITE_PERMISSIONS } from './client.js';
import { commandBuilders } from './commands/index.js';

export function buildCommandPayloads(): RESTPostAPIChatInputApplicationCommandsJSONBody[] {
  return commandBuilders.map((builder) => builder.toJSON());
}

export async function deployCommands(
  env: DeployEnvConfig = loadDeployEnv(),
  restOverride?: Pick<REST, 'put'>,
): Promise<{ scope: 'guild' | 'global'; count: number }> {
  const payloads = buildCommandPayloads();
  const rest =
    restOverride ?? new REST({ version: '10' }).setToken(env.DISCORD_TOKEN);

  const route = env.DISCORD_GUILD_ID
    ? Routes.applicationGuildCommands(env.DISCORD_CLIENT_ID, env.DISCORD_GUILD_ID)
    : Routes.applicationCommands(env.DISCORD_CLIENT_ID);

  await rest.put(route, { body: payloads });

  return {
    scope: env.DISCORD_GUILD_ID ? 'guild' : 'global',
    count: payloads.length,
  };
}

const isMain =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  loadDotEnvIfPresent();
  const env = loadDeployEnv();
  const result = await deployCommands(env);
  console.log(
    JSON.stringify({
      msg: 'Deployed Discord slash commands',
      scope: result.scope,
      count: result.count,
      guildId: env.DISCORD_GUILD_ID ?? null,
      leastPrivilegePermissions: BOT_INVITE_PERMISSIONS,
    }),
  );
}
