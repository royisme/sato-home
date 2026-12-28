// A failed read shown where it happened (k-webui-1, 13): the real reason and a retry, on openbot's
// composer notice. The last good data stays on screen beside it.
//
// Callers: `Sidebar.tsx` for the list and the attention, `Timeline.tsx` for a room's lines.
import { ComposerNotice } from "./conversation/ComposerParts";
import { Button, useText } from "./ui";

export function InlineError(props: { text: string; onRetry: () => void }) {
  const { t } = useText();
  return (
    <div class="webui-inline-error" role="alert">
      <ComposerNotice
        tone="danger"
        body={props.text}
        action={
          <Button variant="outline" size="sm" type="button" onClick={() => props.onRetry()}>
            {t("common.retry")}
          </Button>
        }
      />
    </div>
  );
}
