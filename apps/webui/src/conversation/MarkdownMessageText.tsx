// Message Markdown for homeAgent's own conversation layer (k-webui-own-3): a message's source becomes
// elements, token by token, so raw HTML in a message is only ever text and no message string is parsed as
// HTML. A link keeps its address only when `safeHref` allows it. The one `innerHTML` here is the code
// highlighter's output, which escapes the code it wraps. The same tokens give `markdownPlainText`.
//
// Callers: `ChatMessageRow.tsx`, `EventRow.tsx` and `LibraryParts.tsx` show a body; `rows.ts` takes a
// list preview from `markdownPlainText`.

import type { JSX } from "@solidjs/web";
import { Dynamic } from "@solidjs/web";
import { highlightText, type ShjLanguage } from "@speed-highlight/core";
import { Marked, type MarkedToken, type Token, type Tokens } from "marked";
import markedCjkFriendly from "marked-cjk-friendly";
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import { type AgentProfile, Button, type ChatTagReference, chatTagReferences, useText } from "../ui";

/** An `@[name](kind:id)` reference in a message, as the lexer's own inline token. */
interface MentionToken extends Tokens.Generic {
  type: "mention";
  reference: ChatTagReference;
}

const markdown = new Marked({
  gfm: true,
  breaks: true,
  extensions: [
    {
      name: "mention",
      level: "inline",
      start: (source) => source.indexOf("@["),
      tokenizer(source): MentionToken | undefined {
        if (!source.startsWith("@[")) return undefined;
        // A reference never spans lines, so one line is enough to read it.
        const reference = chatTagReferences(source.split("\n", 1)[0] ?? "")[0];
        if (reference?.start !== 0) return undefined;
        return { type: "mention", raw: source.slice(0, reference.end), reference };
      },
    },
  ],
});
markdown.use(markedCjkFriendly());

const isMention = (token: Token): token is MentionToken => token.type === "mention";
/** Every other token is marked's own: `mention` is the only extension above. */
const isMarked = (token: Token): token is MarkedToken => !isMention(token);

const ENTITIES: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", String.fromCodePoint(160)],
]);

/** The characters that entities stand for: marked leaves them to an HTML parser, and there is none here. */
function decodeEntities(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-z]+));/g, (whole, decimal, hex, name) => {
    if (name !== undefined) return ENTITIES.get(name) ?? whole;
    const code = decimal === undefined ? Number.parseInt(hex, 16) : Number(decimal);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/**
 * A link's address when it may be opened, else null: `http:`, `https:`, `mailto:`, `#...` or a path of this
 * origin. Anything else is refused, which covers `javascript:`, `vbscript:`, `data:`, a scheme split by a tab or
 * newline, and `//host` or `/\host`, which browsers read as another host.
 */
export function safeHref(raw: string): string | null {
  const href = decodeEntities(raw).trim();
  if (/[\s\p{Cc}]/u.test(href)) return null;
  if (/^(?:https?:|mailto:)/i.test(href)) return href;
  return href.startsWith("#") || /^\/(?![/\\])/.test(href) ? href : null;
}

/** The one tag that renders: a table cell has no other way to hold a line break. Every other tag stays visible text. */
const isBreakTag = (raw: string): boolean => /^<br\s*\/?>$/i.test(raw.trim());

/** The words of one token, without its syntax. */
function plainOf(token: Token): string {
  if (isMention(token)) return `@${token.reference.name}`;
  if (!isMarked(token)) return token.raw;
  switch (token.type) {
    case "space":
    case "br":
    case "hr":
    case "def":
    case "checkbox":
      return " ";
    case "code":
      return `${token.text} `;
    case "codespan":
    case "escape":
      return token.text;
    case "image":
      return decodeEntities(token.text);
    case "html":
      return isBreakTag(token.raw) ? " " : token.raw;
    case "list":
      return ` ${token.items.map(plainOf).join(" ")}`;
    case "table":
      return [token.header, ...token.rows].map((row) => row.map((cell) => plainText(cell.tokens)).join(" ")).join(" ");
    case "text":
      return token.tokens === undefined ? decodeEntities(token.text) : plainText(token.tokens);
    case "heading":
    case "paragraph":
    case "blockquote":
    case "list_item":
      return `${plainText(token.tokens)} `;
    default:
      return plainText(token.tokens);
  }
}

const plainText = (tokens: readonly Token[]): string => tokens.map(plainOf).join("");

/** A message's words on one line, for a list preview or a search. */
export const markdownPlainText = (source: string): string =>
  plainText(markdown.lexer(source)).replace(/\s+/g, " ").trim();

export type MarkdownMessageTextProps = {
  body: string;
  agents?: readonly AgentProfile[];
  onSelectAgent?: (id: string) => void;
  onOpenLink?: (href: string) => void;
  class?: string;
};

/** What the tokens need from their message: who a mention names and what a press does. */
type Context = Pick<MarkdownMessageTextProps, "agents" | "onSelectAgent" | "onOpenLink">;

function MentionChip(props: { reference: ChatTagReference; context: Context }) {
  const name = () =>
    props.context.agents?.find((agent) => agent.id === props.reference.id)?.name ?? props.reference.name;
  return (
    <Show when={props.reference.kind === "agent"} fallback={`@${props.reference.name}`}>
      <button
        type="button"
        class="ha-mention-chip"
        dir="auto"
        onClick={() => props.context.onSelectAgent?.(props.reference.id)}
      >
        {`@${name()}`}
      </button>
    </Show>
  );
}

function MessageLink(props: { href: string; title?: string | null; context: Context; children: JSX.Element }) {
  const href = () => safeHref(props.href);
  /** Only a web address leaves the page; `mailto:`, `#...` and `/...` keep the browser's own handling. */
  const web = () => /^https?:/i.test(href() ?? "");
  const open = (event: MouseEvent) => {
    const target = href();
    if (target === null || !web() || props.context.onOpenLink === undefined) return;
    event.preventDefault();
    props.context.onOpenLink(target);
  };
  return (
    <Show when={href()} fallback={<span>{props.children}</span>}>
      {(target) => (
        <a
          href={target()}
          title={props.title ?? undefined}
          target={web() ? "_blank" : undefined}
          rel="noopener noreferrer"
          onClick={open}
        >
          {props.children}
        </a>
      )}
    </Show>
  );
}

const inline = (tokens: readonly Token[], context: Context): JSX.Element =>
  tokens.map((token) => renderToken(token, context));

/** A list item's check box and its words: marked puts the box's own token first. */
const listItem = (item: Tokens.ListItem, context: Context): JSX.Element => (
  <li class={item.task ? "message-markdown-task" : undefined}>{inline(item.tokens, context)}</li>
);

function renderToken(token: Token, context: Context): JSX.Element {
  if (isMention(token)) return <MentionChip reference={token.reference} context={context} />;
  if (!isMarked(token)) return token.raw;
  switch (token.type) {
    case "space":
    case "def":
      return null;
    case "br":
      return <br />;
    case "hr":
      return <hr />;
    case "checkbox":
      return <input type="checkbox" checked={token.checked} disabled />;
    case "escape":
      return token.text;
    case "codespan":
      return <code class="message-inline-code">{token.text}</code>;
    case "code":
      return <CodeBlock code={token.text} lang={token.lang} />;
    case "html":
      return isBreakTag(token.raw) ? <br /> : <span class="message-markdown-raw">{token.raw}</span>;
    case "text":
      return token.tokens === undefined ? decodeEntities(token.text) : inline(token.tokens, context);
    case "strong":
      return <strong>{inline(token.tokens, context)}</strong>;
    case "em":
      return <em>{inline(token.tokens, context)}</em>;
    case "del":
      return <del>{inline(token.tokens, context)}</del>;
    case "link":
      return (
        <MessageLink href={token.href} title={token.title} context={context}>
          {inline(token.tokens, context)}
        </MessageLink>
      );
    case "image":
      // A link, not a picture: loading a remote picture would tell its host that the message was read.
      return (
        <MessageLink href={token.href} title={token.title} context={context}>
          {decodeEntities(token.text) || token.href}
        </MessageLink>
      );
    case "heading":
      return (
        <Dynamic component={`h${token.depth}`} class="message-markdown-heading" data-level={String(token.depth)}>
          {inline(token.tokens, context)}
        </Dynamic>
      );
    case "paragraph":
      return <p dir="auto">{inline(token.tokens, context)}</p>;
    case "blockquote":
      return <blockquote>{inline(token.tokens, context)}</blockquote>;
    case "list_item":
      return listItem(token, context);
    case "list":
      return token.ordered ? (
        <ol start={token.start === "" ? undefined : token.start}>
          {token.items.map((item) => listItem(item, context))}
        </ol>
      ) : (
        <ul>{token.items.map((item) => listItem(item, context))}</ul>
      );
    case "table":
      return (
        <div class="message-markdown-table-scroll">
          <table>
            <thead>
              <tr>
                {token.header.map((cell) => (
                  <th data-align={cell.align ?? undefined}>{inline(cell.tokens, context)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {token.rows.map((row) => (
                <tr>
                  {row.map((cell) => (
                    <td data-align={cell.align ?? undefined}>{inline(cell.tokens, context)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

/** The highlighter's languages under the names a fence may use. */
const LANGUAGES: ReadonlyMap<string, ShjLanguage> = new Map<string, ShjLanguage>([
  ["bash", "bash"],
  ["sh", "bash"],
  ["shell", "bash"],
  ["zsh", "bash"],
  ["c", "c"],
  ["cpp", "c"],
  ["c++", "c"],
  ["css", "css"],
  ["csv", "csv"],
  ["diff", "diff"],
  ["docker", "docker"],
  ["dockerfile", "docker"],
  ["go", "go"],
  ["html", "html"],
  ["http", "http"],
  ["ini", "ini"],
  ["java", "java"],
  ["js", "js"],
  ["jsx", "js"],
  ["javascript", "js"],
  ["json", "json"],
  ["log", "log"],
  ["lua", "lua"],
  ["make", "make"],
  ["makefile", "make"],
  ["md", "md"],
  ["markdown", "md"],
  ["perl", "pl"],
  ["py", "py"],
  ["python", "py"],
  ["rs", "rs"],
  ["rust", "rs"],
  ["sql", "sql"],
  ["toml", "toml"],
  ["ts", "ts"],
  ["tsx", "ts"],
  ["typescript", "ts"],
  ["xml", "xml"],
  ["yaml", "yaml"],
  ["yml", "yaml"],
]);

/** How long the Copy button says "Copied". */
const COPIED_MS = 2_000;

function CodeBlock(props: { code: string; lang?: string }) {
  const { t } = useText();
  /** The first word of the fence's info string; the rest is for tools, not the reader. */
  const label = () => (props.lang ?? "").trim().split(/\s+/, 1)[0] ?? "";
  const [html, setHtml] = createSignal<string | null>(null);
  const [copied, setCopied] = createSignal(false);
  let timer: number | undefined;
  let live = true;
  onCleanup(() => {
    live = false;
    if (timer !== undefined) window.clearTimeout(timer);
  });
  // Syncs with the highlighter, which answers later: an answer for older code (a streaming reply) is dropped.
  createEffect(
    () => [props.code, LANGUAGES.get(label().toLowerCase())] as const,
    ([code, language]) => {
      if (language === undefined) {
        setHtml(null);
        return undefined;
      }
      let current = true;
      highlightText(code, language, false).then(
        (next) => {
          if (current) setHtml(next);
        },
        () => {
          if (current) setHtml(null);
        },
      );
      return () => {
        current = false;
      };
    },
  );
  const copy = () => {
    navigator.clipboard?.writeText(props.code).then(
      () => {
        if (!live) return;
        window.clearTimeout(timer);
        setCopied(true);
        timer = window.setTimeout(() => setCopied(false), COPIED_MS);
      },
      // A refused clipboard leaves the label as it was: nothing was copied.
      () => undefined,
    );
  };
  return (
    <div class="message-code-block">
      <div class="message-code-head">
        <span class="message-code-lang">{label()}</span>
        <Button variant="ghost" size="xs" class="message-code-copy" onClick={copy}>
          {t(copied() ? "common.copied" : "common.copy")}
        </Button>
      </div>
      <pre>
        <Show when={html()} fallback={<code>{props.code}</code>}>
          {(markup) => <code innerHTML={markup()} />}
        </Show>
      </pre>
    </div>
  );
}

/**
 * One top-level block. While a reply streams, only the last block's source changes: a block with the same source
 * keeps its elements, and a code block that grows keeps its own state and highlighting.
 */
function MarkdownBlock(props: { token: Token; context: Context }) {
  const code = (): Tokens.Code | null => {
    const token = props.token;
    return isMarked(token) && token.type === "code" ? token : null;
  };
  return (
    <Show
      when={code()}
      fallback={
        <Show when={props.token.raw} keyed>
          {(_raw) => untrack(() => renderToken(props.token, props.context))}
        </Show>
      }
    >
      {(block) => <CodeBlock code={block().text} lang={block().lang} />}
    </Show>
  );
}

/** A message's Markdown as elements; the caller's container carries `message-markdown`. */
export function MarkdownMessageText(props: MarkdownMessageTextProps) {
  // Kept apart from the lexer, so a new message object with the same words is not lexed again.
  const body = createMemo(() => props.body);
  const blocks = createMemo(() => markdown.lexer(body()).filter((token) => token.type !== "space"));
  const content = () => (
    <For each={blocks()} keyed={false}>
      {(token) => <MarkdownBlock token={token()} context={props} />}
    </For>
  );
  return (
    <Show when={props.class} fallback={content()}>
      {(name) => <div class={name()}>{content()}</div>}
    </Show>
  );
}
