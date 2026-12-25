import {
  ActionRowBuilder,
  MessageFlags,
  ModalBuilder,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { LIMITS, RATE_LIMITS } from '../../config/constants.js';
import {
  addTask,
  clearTasks,
  listTasks,
} from '../../db/repositories/taskRepo.js';
import { ensureUser } from '../../db/repositories/userRepo.js';
import { buildTodoComponents, buildTodoEmbed } from '../embeds.js';
import type { BotDeps } from './index.js';
import { extractActorNames } from './pomodoro.js';

export const todoCommandData = new SlashCommandBuilder()
  .setName('todo')
  .setDescription('Manage your private study to-do list')
  .addSubcommand((sub) =>
    sub.setName('view').setDescription('View your open study tasks'),
  )
  .addSubcommand((sub) =>
    sub
      .setName('add')
      .setDescription('Add a new task (opens a modal if title is omitted)')
      .addStringOption((opt) =>
        opt
          .setName('title')
          .setDescription('Task title (1–200 chars)')
          .setMaxLength(LIMITS.MAX_TASK_TITLE_LENGTH),
      )
      .addIntegerOption((opt) =>
        opt
          .setName('estimated_pomodoros')
          .setDescription('Estimated focus blocks (1–20)')
          .setMinValue(LIMITS.MIN_ESTIMATED_POMOS)
          .setMaxValue(LIMITS.MAX_ESTIMATED_POMOS),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('clear')
      .setDescription('Remove completed or all tasks')
      .addStringOption((opt) =>
        opt
          .setName('scope')
          .setDescription('Which tasks to clear')
          .addChoices(
            { name: 'Completed Tasks', value: 'completed' },
            { name: 'All Tasks', value: 'all' },
          ),
      ),
  );

export function buildTodoAddModal(): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId('todo:add_modal')
    .setTitle('Add Study Task');

  const titleInput = new TextInputBuilder()
    .setCustomId('title')
    .setLabel(`Task Title (1–${LIMITS.MAX_TASK_TITLE_LENGTH} chars)`)
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMaxLength(LIMITS.MAX_TASK_TITLE_LENGTH);

  const estimateInput = new TextInputBuilder()
    .setCustomId('estimated_pomodoros')
    .setLabel(
      `Estimated Pomodoros (${LIMITS.MIN_ESTIMATED_POMOS}–${LIMITS.MAX_ESTIMATED_POMOS})`,
    )
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setValue('1')
    .setMaxLength(2);

  modal.addComponents(
    new ActionRowBuilder<TextInputBuilder>().addComponents(titleInput),
    new ActionRowBuilder<TextInputBuilder>().addComponents(estimateInput),
  );
  return modal;
}

export async function handleTodoCommand(
  interaction: ChatInputCommandInteraction,
  deps: BotDeps,
): Promise<void> {
  const subcommand = interaction.options.getSubcommand();
  const actor = extractActorNames(interaction);

  if (subcommand === 'add') {
    const title = interaction.options.getString('title');
    if (title === null) {
      await interaction.showModal(buildTodoAddModal());
      return;
    }

    const rl = deps.rateLimiter.consume(
      'todo_add',
      actor.userId,
      RATE_LIMITS.TODO_ADD,
    );
    if (!rl.allowed) {
      const waitSec = Math.ceil(rl.retryAfterMs / 1000);
      await interaction.reply({
        content: `You are adding tasks too fast. Please wait ${waitSec}s.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const estimated =
      interaction.options.getInteger('estimated_pomodoros') ?? 1;

    const added = await addTask(deps.db, {
      userId: actor.userId,
      guildId: interaction.guildId,
      title,
      estimatedPomodoros: estimated,
      username: actor.username,
      displayName: actor.displayName,
    });

    if (!added.ok) {
      const msg =
        added.reason === 'task_cap_reached'
          ? `You have reached the cap of **${LIMITS.MAX_OPEN_TASKS}** open tasks. Complete or clear tasks first.`
          : added.reason === 'invalid_title'
            ? `Task title must be 1–${LIMITS.MAX_TASK_TITLE_LENGTH} characters.`
            : `Estimated pomodoros must be between ${LIMITS.MIN_ESTIMATED_POMOS} and ${LIMITS.MAX_ESTIMATED_POMOS}.`;
      await interaction.editReply({ content: msg });
      return;
    }

    const tasks = await listTasks(deps.db, actor.userId);
    const openTasks = tasks.filter((t) => t.is_completed === 0);
    const completedCount = tasks.length - openTasks.length;

    await interaction.editReply({
      content: `✅ Added task: **${added.task.title}**`,
      embeds: [buildTodoEmbed(tasks, completedCount)],
      components: buildTodoComponents(openTasks),
    });
    return;
  }

  if (subcommand === 'view') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await ensureUser(deps.db, actor.userId, actor.username, actor.displayName);

    const tasks = await listTasks(deps.db, actor.userId);
    const openTasks = tasks.filter((t) => t.is_completed === 0);
    const completedCount = tasks.length - openTasks.length;

    await interaction.editReply({
      embeds: [buildTodoEmbed(tasks, completedCount)],
      components: buildTodoComponents(openTasks),
    });
    return;
  }

  if (subcommand === 'clear') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await ensureUser(deps.db, actor.userId, actor.username, actor.displayName);

    const scopeRaw = interaction.options.getString('scope') ?? 'completed';
    const scope = scopeRaw === 'all' ? 'all' : 'completed';
    const deleted = await clearTasks(deps.db, actor.userId, scope);

    await interaction.editReply({
      content:
        deleted > 0
          ? `🧹 Cleared **${deleted}** ${scope === 'all' ? '' : 'completed '}task(s).`
          : 'No matching tasks to clear.',
    });
  }
}
