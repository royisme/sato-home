// The column layout `config list` prints (k-cli-1): one header per group, then each field's full
// path padded to that group's widest, then its value. Colour is a parameter, so a pipe gets plain
// text and the tests need no terminal; `styleText` stays plain by itself when stdout is not a TTY.
import { styleText } from "node:util";

/** One field of a group: the path `config get` and `config set` take, its value lines, its env state. */
export type ListField = {
  path: string;
  /** One line per value: one for a leaf, one per array item; empty when the field shows a state only. */
  values: string[];
  /** The env key's state (`set (file)`, `unset`, ...), printed dim after the value. */
  state?: string;
};

/** `text` in `format` only when `color`. */
const styled = (color: boolean, format: "bold" | "dim", text: string): string => (color ? styleText(format, text) : text);

/** The value column of one field: the first value on the path line, a state dim after it or alone. */
function valueLines({ values, state }: ListField, color: boolean): string[] {
  const [first = "", ...rest] = values;
  if (state === undefined) return [first, ...rest];
  const dim = styled(color, "dim", state);
  return [first === "" ? dim : `${first} (${dim})`, ...rest];
}

/** A group's lines: the header, then every field with its value lines in one column. */
export function groupLines(header: string, fields: ListField[], color = false): string[] {
  const width = Math.max(0, ...fields.map(({ path }) => path.length));
  const lines = [styled(color, "bold", header)];
  for (const field of fields) {
    const [first = "", ...rest] = valueLines(field, color);
    lines.push(`  ${field.path.padEnd(width)}  ${first}`);
    lines.push(...rest.map((line) => `  ${"".padEnd(width)}  ${line}`));
  }
  return lines;
}
