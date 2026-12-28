// A round's text ends where the model begins a tool call in its text (d-toolmarkup-1): that is not words, so it is not spoken, kept or read back.

// The forms seen in real rows; one list for every model and both minds. Add a form only when a real row shows it.
export const TOOL_MARKUP = ["<tool_call", "]<]minimax[>"] as const;

export function markupCut() {
  let held = "";
  let cut = false;
  let dropped = 0;
  return {
    push(delta: string): string {
      if (cut) {
        dropped += delta.length;
        return "";
      }
      const s = held + delta;
      let first = -1;
      for (const marker of TOOL_MARKUP) {
        const i = s.indexOf(marker);
        if (i !== -1 && (first === -1 || i < first)) first = i;
      }
      if (first !== -1) {
        cut = true;
        dropped += s.length - first;
        held = "";
        return s.slice(0, first);
      }
      let k = 0;
      for (const marker of TOOL_MARKUP) {
        for (let len = Math.min(marker.length - 1, s.length); len > k; len -= 1) {
          if (s.endsWith(marker.slice(0, len))) {
            k = len;
            break;
          }
        }
      }
      held = s.slice(s.length - k);
      return s.slice(0, s.length - k);
    },
    end(): string {
      if (cut) return "";
      const tail = held;
      held = "";
      return tail;
    },
    dropped(): number {
      return dropped;
    },
  };
}
