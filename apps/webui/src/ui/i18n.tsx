// Lightweight bilingual text provider for homeAgent's own WebUI (k-webui-own):
// serves all shared UI labels and locale-aware date formatting via Solid context.
//
// Callers: `main.tsx` wraps `<App />` in `<TextProvider locale={locale}>`; pages read `useText()`.
import type { JSX } from "@solidjs/web";
import { createContext, useContext } from "solid-js";

export type UiLocale = "en" | "zh";

const EN: ReadonlyMap<string, string> = new Map([
  ["app.rail.settings", "Settings"],
  ["attachment.notFound", "File not found"],
  ["chat.activity.waitingForApproval", "Waiting for your approval"],
  ["chat.message.you", "You"],
  ["common.back", "Back"],
  ["common.cancel", "Cancel"],
  ["common.close", "Close"],
  ["common.copy", "Copy"],
  ["common.copied", "Copied"],
  ["common.delete", "Delete"],
  ["common.edit", "Edit"],
  ["common.pin", "Pin"],
  ["common.unpin", "Unpin"],
  ["common.remove", "Remove"],
  ["common.retry", "Retry"],
  ["common.save", "Save"],
  ["common.saving", "Saving…"],
  ["common.search", "Search"],
  ["composer.send.message", "Send message"],
  ["composer.stop", "Stop"],
  ["composer.mention", "Mention"],
  ["composer.everyone", "Everyone"],
  ["customProvider.discovery.empty", "No models discovered from this endpoint."],
  ["customProvider.discovery.found", "Found {count} models"],
  ["customProvider.field.apiKey", "API key"],
  ["customProvider.field.apiKeyKeptHint", "Leave blank to keep the stored key."],
  ["customProvider.field.baseUrl", "Base URL"],
  ["customProvider.model.add", "Add model"],
  ["customProvider.model.remove", "Remove model"],
  ["customProvider.models", "Models"],
  ["prompt.approval.allow", "Allow"],
  ["prompt.approval.deny", "Deny"],
  ["prompt.approval.title", "Approval required"],
  ["provider.settings.endpointModels", "{url} · {count} models"],
  ["provider.settings.noEndpoints", "No providers configured yet."],
  ["provider.settings.open", "Open {name}"],
  ["settings.appearance.theme.description", "Follow your system theme or force light or dark mode."],
  ["settings.appearance.theme.title", "Theme"],
  ["settings.appearance.system", "System"],
  ["settings.appearance.light", "Light"],
  ["settings.appearance.dark", "Dark"],
  ["settings.language.title", "Language"],
  ["settings.language.system", "System"],
  ["settings.sections.label", "Settings sections"],
  ["settings.tab.general.title", "General"],
  ["sidebar.nav.label", "Sidebar navigation"],
  ["sidebar.pinned", "Pinned"],
  ["sidebar.waiting.label", "Items waiting for you"],
  ["sidebar.waiting.title", "Waiting"],
  ["bot.create.title", "New bot"],
  ["bot.create.submit", "Create"],
  ["bot.create.submitting", "Creating…"],
  ["bot.name", "Name"],
  ["bot.purpose", "Instructions"],
]);

const ZH: ReadonlyMap<string, string> = new Map([
  ["app.rail.settings", "设置"],
  ["attachment.notFound", "找不到文件"],
  ["chat.activity.waitingForApproval", "等待你的批准"],
  ["chat.message.you", "你"],
  ["common.back", "返回"],
  ["common.cancel", "取消"],
  ["common.close", "关闭"],
  ["common.copy", "复制"],
  ["common.copied", "已复制"],
  ["common.delete", "删除"],
  ["common.edit", "编辑"],
  ["common.pin", "置顶"],
  ["common.unpin", "取消置顶"],
  ["common.remove", "移除"],
  ["common.retry", "重试"],
  ["common.save", "保存"],
  ["common.saving", "正在保存…"],
  ["common.search", "搜索"],
  ["composer.send.message", "发送消息"],
  ["composer.stop", "停止"],
  ["composer.mention", "提及"],
  ["composer.everyone", "所有人"],
  ["customProvider.discovery.empty", "未从此地址发现可用模型。"],
  ["customProvider.discovery.found", "发现 {count} 个模型"],
  ["customProvider.field.apiKey", "API 密钥"],
  ["customProvider.field.apiKeyKeptHint", "留空将保留已保存的密钥。"],
  ["customProvider.field.baseUrl", "接口地址"],
  ["customProvider.model.add", "添加模型"],
  ["customProvider.model.remove", "移除模型"],
  ["customProvider.models", "模型列表"],
  ["prompt.approval.allow", "允许"],
  ["prompt.approval.deny", "拒绝"],
  ["prompt.approval.title", "需要审批"],
  ["provider.settings.endpointModels", "{url} · {count} 个模型"],
  ["provider.settings.noEndpoints", "还没有配置模型供应商。"],
  ["provider.settings.open", "打开 {name}"],
  ["settings.appearance.theme.description", "跟随系统外观，或固定为浅色或深色模式。"],
  ["settings.appearance.theme.title", "主题"],
  ["settings.appearance.system", "跟随系统"],
  ["settings.appearance.light", "浅色"],
  ["settings.appearance.dark", "深色"],
  ["settings.language.title", "语言"],
  ["settings.language.system", "跟随系统"],
  ["settings.sections.label", "设置分类"],
  ["settings.tab.general.title", "通用"],
  ["sidebar.nav.label", "侧边栏导航"],
  ["sidebar.pinned", "置顶"],
  ["sidebar.waiting.label", "等待处理的事项"],
  ["sidebar.waiting.title", "待处理"],
  ["bot.create.title", "新建 bot"],
  ["bot.create.submit", "创建"],
  ["bot.create.submitting", "正在创建…"],
  ["bot.name", "名称"],
  ["bot.purpose", "人设与说明"],
]);

export type TextApi = {
  locale: UiLocale;
  t: (key: string, values?: Record<string, string | number>) => string;
  format: {
    date: (value: Date | number, options?: Intl.DateTimeFormatOptions) => string;
  };
};

function makeTextApi(locale: UiLocale): TextApi {
  const table = locale === "zh" ? ZH : EN;
  const tag = locale === "zh" ? "zh-CN" : "en-US";
  return {
    locale,
    t(key, values) {
      const template = table.get(key) ?? EN.get(key) ?? key;
      if (values === undefined) return template;
      return template.replace(/\{(\w+)\}/g, (_whole, name: string) => {
        const replacement = values[name];
        return replacement === undefined ? `{${name}}` : String(replacement);
      });
    },
    format: {
      date(value, options) {
        const date = value instanceof Date ? value : new Date(value);
        return new Intl.DateTimeFormat(tag, options).format(date);
      },
    },
  };
}

const TextContext = createContext<TextApi>(makeTextApi("en"));

export function TextProvider(props: { locale?: UiLocale | string; children: JSX.Element }) {
  const resolved = (): UiLocale => (props.locale === "zh" ? "zh" : "en");
  const api: TextApi = {
    get locale() {
      return resolved();
    },
    t(key, values) {
      return makeTextApi(resolved()).t(key, values);
    },
    format: {
      date(value, options) {
        return makeTextApi(resolved()).format.date(value, options);
      },
    },
  };
  return <TextContext value={api}>{props.children}</TextContext>;
}

export function useText(): TextApi {
  return useContext(TextContext);
}
