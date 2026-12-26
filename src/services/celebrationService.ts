import type { Client } from '@libsql/client';
import { EmbedBuilder } from 'discord.js';
import {
  sanitizeMentionText,
  STREAK_CONSTANTS,
  XP_CONSTANTS,
} from '../config/constants.js';
import { withDbRetry } from '../db/client.js';
import { getGuildSettings } from '../db/repositories/guildRepo.js';
import { getUser } from '../db/repositories/userRepo.js';
import type { AppLogger } from '../logging/logger.js';
import type { NotificationService } from './notificationService.js';
import type { ProgressionResult } from './progressionService.js';

export interface CelebrationServiceDeps {
  client: Client;
  notifications: NotificationService;
  logger?: AppLogger;
}

function isMilestoneStreak(streak: number | null): streak is 7 | 30 | 100 {
  return (
    streak !== null &&
    (STREAK_CONSTANTS.MILESTONE_STREAKS as readonly number[]).includes(streak)
  );
}

export async function dispatchStudyWinsCelebrations(
  deps: CelebrationServiceDeps,
  progression: ProgressionResult,
  displayNameOverride?: string,
): Promise<boolean> {
  if (!progression.publicWins) {
    return false;
  }

  const milestoneLevels = progression.milestoneLevelsReached.filter(
    (lvl) => lvl > 0 && lvl % XP_CONSTANTS.LEVEL_MILESTONE_INTERVAL === 0,
  );
  const milestoneStreak = isMilestoneStreak(
    progression.streakResult.milestoneStreakHit,
  )
    ? progression.streakResult.milestoneStreakHit
    : null;
  const unlocked = progression.newlyUnlockedAchievements;

  if (
    milestoneLevels.length === 0 &&
    milestoneStreak === null &&
    unlocked.length === 0
  ) {
    return false;
  }

  const guildSettings = await withDbRetry(
    () => getGuildSettings(deps.client, progression.guildId),
    deps.logger,
  );
  if (!guildSettings.wins_channel_id) {
    return false;
  }

  let rawName = displayNameOverride;
  if (!rawName) {
    const user = await withDbRetry(
      () => getUser(deps.client, progression.userId),
      deps.logger,
    );
    rawName = user?.display_name || user?.username || 'Student';
  }
  const safeName = sanitizeMentionText(rawName) || 'Student';

  const lines: string[] = [];
  if (milestoneLevels.length > 0) {
    const levelLabel = milestoneLevels.map((lvl) => `Level ${lvl}`).join(', ');
    lines.push(`⭐ **Level Milestone:** Reached **${levelLabel}**!`);
  }
  if (milestoneStreak !== null) {
    lines.push(
      `🔥 **Streak Milestone:** Hit a **${milestoneStreak}-day** study streak!`,
    );
  }
  for (const ach of unlocked) {
    const safeAchName = sanitizeMentionText(ach.name);
    const safeAchDesc = sanitizeMentionText(ach.description);
    lines.push(
      `${ach.badge_emoji} **Badge Unlocked — ${safeAchName}** (+${ach.xp_reward} XP): ${safeAchDesc}`,
    );
  }

  const embed = new EmbedBuilder()
    .setTitle(`🏆 Study Win — ${safeName}`)
    .setColor(0xf1c40f)
    .setDescription(lines.join('\n').slice(0, 4096))
    .setFooter({
      text: `Level ${progression.newLevel} • ${progression.totalXpAfter.toLocaleString('en-US')} Total XP`,
    });

  return deps.notifications.sendChannelMessage(
    guildSettings.wins_channel_id,
    {
      content: `🎉 <@${progression.userId}>`,
      embeds: [embed],
      allowed_mentions: { parse: [], users: [progression.userId] },
    },
    [progression.userId],
  );
}

export class CelebrationService {
  private readonly deps: CelebrationServiceDeps;

  constructor(deps: CelebrationServiceDeps) {
    this.deps = deps;
  }

  async dispatchStudyWinsCelebrations(
    progression: ProgressionResult,
    displayNameOverride?: string,
  ): Promise<boolean> {
    return dispatchStudyWinsCelebrations(
      this.deps,
      progression,
      displayNameOverride,
    );
  }

  async dispatchMany(progressions: ProgressionResult[]): Promise<number> {
    let sent = 0;
    for (const progression of progressions) {
      const ok = await this.dispatchStudyWinsCelebrations(progression);
      if (ok) {
        sent += 1;
      }
    }
    return sent;
  }
}

export function createCelebrationService(
  deps: CelebrationServiceDeps,
): CelebrationService {
  return new CelebrationService(deps);
}
