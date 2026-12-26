import { MessageFlags, type Interaction } from 'discord.js';
import {
  handleAutocomplete,
  handleChatInputCommand,
  type BotDeps,
} from '../commands/index.js';
import {
  handlePomodoroButton,
  handlePomodoroModal,
} from '../components/pomodoroComponents.js';
import {
  handleTodoModal,
  handleTodoSelectMenu,
} from '../components/todoComponents.js';
import {
  handleVcIdleButton,
  VC_IDLE_CONFIRM_PREFIX,
} from '../components/vcIdleComponents.js';
import type { VcTracker } from '../../services/vcTracker.js';

export async function handleInteractionCreate(
  interaction: Interaction,
  deps: BotDeps & { vcTracker?: VcTracker },
): Promise<void> {
  try {
    if (interaction.isAutocomplete()) {
      await handleAutocomplete(interaction);
      return;
    }

    if (interaction.isChatInputCommand()) {
      await handleChatInputCommand(interaction, deps);
      return;
    }

    if (interaction.isButton()) {
      if (interaction.customId.startsWith('pomo:')) {
        await handlePomodoroButton(interaction, deps);
      } else if (interaction.customId.startsWith(VC_IDLE_CONFIRM_PREFIX)) {
        await handleVcIdleButton(interaction, deps);
      }
      return;
    }

    if (interaction.isStringSelectMenu()) {
      if (interaction.customId === 'todo:toggle') {
        await handleTodoSelectMenu(interaction, deps);
      }
      return;
    }

    if (interaction.isModalSubmit()) {
      if (interaction.customId.startsWith('pomo:custom_modal:')) {
        await handlePomodoroModal(interaction, deps);
      } else if (interaction.customId === 'todo:add_modal') {
        await handleTodoModal(interaction, deps);
      }
    }
  } catch (err) {
    deps.logger?.error(
      {
        interactionId: interaction.id,
        type: interaction.type,
        err: err instanceof Error ? err.message : String(err),
      },
      'Unhandled error while processing Discord interaction',
    );

    if (interaction.isAutocomplete()) {
      return;
    }

    const msg = 'An unexpected error occurred. Please try again shortly.';
    try {
      if (interaction.deferred && !interaction.replied) {
        await interaction.editReply({ content: msg });
      } else if (interaction.replied) {
        await interaction.followUp({
          content: msg,
          flags: MessageFlags.Ephemeral,
        });
      } else {
        await interaction.reply({
          content: msg,
          flags: MessageFlags.Ephemeral,
        });
      }
    } catch {
      // Ignore secondary Discord reply errors (e.g. expired interaction token)
    }
  }
}
