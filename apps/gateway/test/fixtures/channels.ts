// Channel implementations used by controller integration tests (k-chan-2). Kept in the cross-module
// fixture directory so `agent/` imports no channel adapter; these are real functions over test I/O.
export { createTelegramChat } from "../../src/channels/telegram/telegram-chat";
export { createTelegramImage } from "../../src/channels/telegram/telegram-image";
export { createTelegramTools } from "../../src/channels/telegram/telegram-tools";
export { telegramCard } from "../../src/channels/telegram/telegram-card";
export { COMMAND_MENU, tasksText } from "../../src/channels/telegram/telegram-commands";
export { cardText } from "../../src/channels/telegram/telegram-cards";
export { createStopButtons, stopKeyboard } from "../../src/channels/telegram/telegram-stop";
export { TELEGRAM_TAG, TELEGRAM_VOICE_TAG, telegramChannel } from "../../src/channels/telegram/telegram-tags";
export { pageCard } from "../../src/channels/page/gateway";
