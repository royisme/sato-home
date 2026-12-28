/** C9: commander's error line without a value the user typed; names, counts and choices stay. */
export function hideTyped(text: string): string {
  return text
    .replace(/^(error: unknown (?:command|option) )'[\s\S]*'((?:\n\(Did you mean [^'\n]*\?\))?\n)$/, "$1'***'$2")
    .replace(/^(error: command-argument value )'[\s\S]*'( is invalid for argument '[^'\n]*'\.)/, "$1'***'$2")
    .replace(/^(error: option '[^'\n]*' argument )'[\s\S]*'( is invalid\.)/, "$1'***'$2")
    .replace(/^(error: too many arguments(?: for '[^'\n]*')?\. Expected \d+ arguments? but got \d+): [\s\S]*\.\n$/, "$1.\n");
}
