// An HTML page as lines of text with absolute links, for `web_fetch` (`agent/web-tools.ts`): the
// host gives a result a shape and never chooses which part of it matters (section 2a, "Shape is
// delivery", docs/arch/kernel-line.md; k-webpage-1). HTMLRewriter leaves entities raw in text and in
// attributes, so both go through `decodeEntities`; a test calls both functions directly.
// k-webtools-1: `markdown` adds Markdown shape (code fences, inline code, list markers, quotes, pipe
// tables), which `web_fetch` asks for; the default keeps the plain lines above. A page with a
// `<main>` or `<article>` loses its `<nav>`, `<footer>` and `<aside>` unless `includeChrome` is
// set, so a page without one loses nothing.

/** Elements dropped with all they hold: code, fallback text, templates and drawings are not page text. */
const DROP = "script,style,noscript,template,svg";
/** Elements that each start a new line of the result; an `hN` line starts with N `#` and a space. */
const BLOCK =
  "title,p,div,section,article,main,header,footer,nav,aside,ul,ol,li,h1,h2,h3,h4,h5,h6,pre,blockquote,table,tr,dl,dt,dd,figure,figcaption,form,fieldset,details,summary,address,hr,br";
/** Page chrome, left out only when the page marks its main part. */
const CHROME = "nav,footer,aside";
/** A page that marks its main part; must not match `<mainframe>` or `<articles>`. */
const MAIN_PART = /<(main|article)[\s>/]/i;
/** Private-use marks for the post-pass: a code block's start and end, and one level of quote. */
const FENCE_OPEN = String.fromCharCode(0xe000);
const FENCE_CLOSE = String.fromCharCode(0xe001);
const QUOTE = String.fromCharCode(0xe002);
/** A line's leading blanks and quote marks; must not reach past the first visible character. */
const LEADING_QUOTES = new RegExp(`^[\\s${QUOTE}]*`);
/** One code block between its marks. */
const CODE_BLOCK = new RegExp(`${FENCE_OPEN}([\\s\\S]*?)${FENCE_CLOSE}`);
/** The six named entities a page's text needs; every other name stays as written. */
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };

// The regex must not match a bare `&`, a name without its semicolon (`&copy`) or a name it does not
// know (`&copy;`); a numeric reference of 0 or beyond 0x10FFFF matches but stays as written.
export const decodeEntities = (text: string): string =>
  text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] !== "#") return NAMED[code.toLowerCase()] ?? whole;
    const point = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
    return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : whole;
  });

export type PageTextOptions = { includeChrome?: boolean; markdown?: boolean };

/** The lines outside code blocks: collapsed, trimmed, quote marks turned into `> `, blank lines dropped. */
const plainLines = (segment: string) =>
  segment.split("\n").flatMap((line) => {
    const depth = (LEADING_QUOTES.exec(line)?.[0] ?? "").split(QUOTE).length - 1;
    const words = line.replaceAll(QUOTE, "").replace(/\s+/g, " ").trim();
    return words === "" ? [] : [`${"> ".repeat(depth)}${words}`];
  });

export async function pageText(html: string, url: string, options: PageTextOptions = {}): Promise<string> {
  const md = options.markdown === true;
  const out: string[] = [];
  // `url` is the response URL; the first `base[href]` outside a dropped element takes over as the
  // base of the links that follow it in the stream, as a browser does (k-webpage-1).
  let base = url;
  let baseSet = false;
  let dropped = 0;
  let link = 0;
  let pre = 0;
  let quote = 0;
  const lists: { ordered: boolean; n: number }[] = [];
  const tables: { rows: string[][]; row: string[] | undefined }[] = [];
  const newline = () => `\n${QUOTE.repeat(quote)}`;
  const drop = options.includeChrome !== true && MAIN_PART.test(html) ? `${DROP},${CHROME}` : DROP;
  const rewriter = new HTMLRewriter()
    .on(drop, {
      element(el) {
        // A self-closing tag (`<svg/>`, `canHaveContent` false) drops nothing and needs no
        // end-tag handler: HTMLRewriter throws `No end tag.` for one (k-webpage-1).
        if (!el.canHaveContent) return;
        dropped++;
        el.onEndTag(() => {
          dropped--;
        });
      },
    })
    .on("base[href]", {
      element(el) {
        if (dropped > 0 || baseSet) return;
        baseSet = true;
        try {
          base = new URL(decodeEntities(el.getAttribute("href") ?? ""), url).href;
        } catch {
          // base stays url
        }
      },
    })
    .on(BLOCK, {
      element(el) {
        if (dropped > 0) return;
        const tag = el.tagName;
        // In Markdown, a table's rows and cells are the table handler's, and a code block keeps its text as written.
        if (md && (pre > 0 || tag === "table" || tag === "tr" || tables.length > 0)) return;
        if (md && tag === "pre") {
          pre++;
          out.push(`${newline()}${FENCE_OPEN}`);
          el.onEndTag(() => {
            pre--;
            if (dropped === 0) out.push(`${FENCE_CLOSE}${newline()}`);
          });
          return;
        }
        if (md && tag === "blockquote") quote++;
        if (md && (tag === "ul" || tag === "ol")) lists.push({ ordered: tag === "ol", n: 0 });
        const level = /^h([1-6])$/.exec(tag)?.[1];
        const list = lists.at(-1);
        const marker = md && tag === "li" && list !== undefined ? (list.ordered ? `${++list.n}. ` : "- ") : "";
        out.push(link > 0 ? " " : `${newline()}${level === undefined ? "" : `${"#".repeat(Number(level))} `}${marker}`);
        if (el.canHaveContent)
          el.onEndTag(() => {
            if (md && tag === "blockquote") quote--;
            if (md && (tag === "ul" || tag === "ol")) lists.pop();
            if (dropped === 0) out.push(link > 0 ? " " : newline());
          });
      },
    })
    .on("table,tr,td,th", {
      element(el) {
        if (!md || dropped > 0 || pre > 0) return;
        const tag = el.tagName;
        if (tag === "table") {
          tables.push({ rows: [], row: undefined });
          el.onEndTag(() => {
            const { rows } = tables.pop()!;
            const width = Math.max(0, ...rows.map((row) => row.length));
            if (width === 0) return;
            const line = (cells: string[]) => `| ${Array.from({ length: width }, (_, i) => cells[i] ?? "").join(" | ")} |`;
            const body = [line(rows[0]!), line(Array<string>(width).fill("---")), ...rows.slice(1).map(line)];
            // A table inside a cell becomes that cell's text; any other table is lines of its own.
            const outer = tables.at(-1);
            if (outer?.row !== undefined) outer.row.push(body.join(" "));
            else out.push(`${newline()}${body.join(newline())}${newline()}`);
          });
          return;
        }
        const table = tables.at(-1);
        if (table === undefined) return;
        if (tag === "tr") {
          table.row = [];
          el.onEndTag(() => {
            if (table.row !== undefined && table.row.length > 0) table.rows.push(table.row);
            table.row = undefined;
          });
          return;
        }
        const at = out.length;
        el.onEndTag(() => {
          const cell = out.splice(at).join("").replaceAll(QUOTE, "").replace(/\s+/g, " ").trim().replaceAll("|", "\\|");
          (table.row ??= []).push(cell);
        });
      },
    })
    .on("td,th", {
      element(el) {
        if (md) return;
        el.onEndTag(() => {
          if (dropped === 0) out.push(" ");
        });
      },
    })
    .on("code", {
      element(el) {
        if (!md || dropped > 0 || pre > 0 || !el.canHaveContent) return;
        out.push("`");
        el.onEndTag(() => {
          if (dropped === 0) out.push("`");
        });
      },
    })
    .on("a[href]", {
      element(el) {
        if (dropped > 0 || link > 0 || pre > 0) return;
        const href = decodeEntities(el.getAttribute("href") ?? "");
        let url = "";
        try {
          url = new URL(href, base).href;
        } catch {
          return;
        }
        if (href.startsWith("#") || !/^https?:/i.test(url)) return;
        link++;
        const at = out.push("[") - 1;
        el.onEndTag(() => {
          link--;
          const label = out
            .splice(at)
            .slice(1)
            .join("")
            .replaceAll(QUOTE, "")
            .replace(/\s+/g, " ")
            .trim();
          if (label !== "") out.push(`[${label}](${url})`);
        });
      },
    })
    .on("*", {
      text(chunk) {
        if (dropped === 0) out.push(link > 0 ? decodeEntities(chunk.text).replace(/\s+/g, " ") : decodeEntities(chunk.text));
      },
    });
  await rewriter.transform(new Response(html)).text();
  // Odd segments are code blocks, kept as written; the rest become plain lines.
  return out
    .join("")
    .split(CODE_BLOCK)
    .flatMap((segment, index) => {
      if (index % 2 === 0) return plainLines(segment);
      const code = segment.replaceAll(QUOTE, "").replace(/^\n+/, "").trimEnd();
      return code === "" ? [] : [`\`\`\`\n${code}\n\`\`\``];
    })
    .join("\n");
}
