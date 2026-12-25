import {
  MessageFlags,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
} from 'discord.js';
import { LIMITS, RATE_LIMITS } from '../../config/constants.js';
import {
  addTask,
  listTasks,
  toggleTaskCompleted,
} from '../../db/repositories/taskRepo.js';
import type { BotDeps } from '../commands/index.js';
import { extractActorNames } from '../commands/pomodoro.js';
import { buildTodoComponents, buildTodoEmbed } from '../embeds.js';

export async function handleTodoSelectMenu(
  interaction: StringSelectMenuInteraction,
  deps: BotDeps,
): Promise<void> {
  if (interaction.customId !== 'todo:toggle') {
    return;
  }

  const rawValue = interaction.values[0];
  const taskId = Number(rawValue);
  if (!Number.isInteger(taskId) || taskId <= 0) {
    await interaction.reply({
      content: 'Invalid task selection.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const actor = extractActorNames(interaction);
  const toggled = await toggleTaskCompleted(deps.db, actor.userId, taskId);
  if (!toggled) {
    await interaction.reply({
      content: 'Task not found.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const tasks = await listTasks(deps.db, actor.userId);
  const openTasks = tasks.filter((t) => t.is_completed === 0);
  const completedCount = tasks.length - openTasks.length;

  await interaction.update({
    embeds: [buildTodoEmbed(tasks, completedCount)],
    components: buildTodoComponents(openTasks),
  });
}

export async function handleTodoModal(
  interaction: ModalSubmitInteraction,
  deps: BotDeps,
): Promise<void> {
  if (interaction.customId !== 'todo:add_modal') {
    return;
  }

  const actor = extractActorNames(interaction);
  const title = interaction.fields.getTextInputValue('title');

  let estRaw = '';
  try {
    estRaw = interaction.fields.getTextInputValue('estimated_pomodoros') ?? '';
  } catch {
    estRaw = '';
  }

  let estimated = 1;
  const trimmedEst = estRaw.trim();
  if (trimmedEst.length > 0) {
    if (!/^\d+$/.test(trimmedEst)) {
      await interaction.reply({
        content: `Estimated pomodoros must be a whole number between ${LIMITS.MIN_ESTIMATED_POMOS} and ${LIMITS.MAX_ESTIMATED_POMOS}.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    estimated = Number(trimmedEst);
    if (
      estimated < LIMITS.MIN_ESTIMATED_POMOS ||
      estimated > LIMITS.MAX_ESTIMATED_POMOS
    ) {
      await interaction.reply({
        content: `Estimated pomodoros must be between ${LIMITS.MIN_ESTIMATED_POMOS} and ${LIMITS.MAX_ESTIMATED_POMOS}.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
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
}
