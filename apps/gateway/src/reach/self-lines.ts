// The gateway's own lines to the owner's phone (s-self-1): the self-test's cause, the guard's
// counts and a build that did not start (s-boot-1) are code, never a model's words. The language
// is the owner's own (s-i18n-tg).
//
// This file is its own module because `channels/telegram/telegram-lines.ts` is full; the lines live with the
// feature that sends them.

import type { Lang } from "../voice/host-lines";

/** The lines the gateway sends about itself: a failed self-test, a stopped self-update and a build that did not start. */
export const SELF_LINES: Record<
  Lang,
  {
    /** The cause in plain words, as the check named it. */
    testFailed(cause: string): string;
    /** The crash-loop guard: the starts in the window and why the update stopped. */
    restartBlocked(starts: number, minutes: number): string;
    /** The one text a failed start sends (s-boot-1). */
    didNotStart(message: string): string;
    /** The restart line's note: the build before this start never came up (s-boot-1). */
    previousDidNotStart(message: string): string;
  }
> = {
  zh: {
    testFailed: (cause) => `⚠ 网关自检失败：${cause}`,
    restartBlocked: (starts, minutes) =>
      `⚠ 网关在 ${minutes} 分钟内启动了 ${starts} 次，已停止自动更新。`,
    didNotStart: (message) => `⚠ 网关没有启动：${message}`,
    previousDidNotStart: (message) => `上一个构建没有启动：${message}`,
  },
  en: {
    testFailed: (cause) => `⚠ The gateway's self-test failed: ${cause}`,
    restartBlocked: (starts, minutes) =>
      `⚠ The gateway started ${starts} times in ${minutes} minutes, so it stopped updating itself.`,
    didNotStart: (message) => `⚠ The gateway did not start: ${message}`,
    previousDidNotStart: (message) => `the previous build did not start: ${message}`,
  },
};
