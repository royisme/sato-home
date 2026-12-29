// What the Workbench's pages share (k-bench-2): the back bar, the expired-session notice, the words for a batch's
// size, its date, and the delete dialog.
//
// Callers: `BenchHome.tsx`, `BenchBatch.tsx` and `BenchCompare.tsx`.
import { createSignal } from "solid-js";
import type { ChatApiDeps } from "../api";
import { reasonOf } from "../chatStore";
import { SessionExpired } from "../modelsApi";
import { openLibraryHash } from "../route";
import { type Locale, ourText, type TextKey } from "../text";
import { Button, ConfirmDialog } from "../ui";
import { removeBatch } from "./api";

export const toBench = () => openLibraryHash("bench");

export const requestWords = (locale: Locale, n: number) =>
  n === 1 ? ourText(locale, "bench.request1") : ourText(locale, "bench.requests", { n });
export const modelWords = (locale: Locale, n: number) =>
  n === 1 ? ourText(locale, "bench.model1") : ourText(locale, "bench.modelCount", { n });
export const runWords = (locale: Locale, n: number) =>
  n === 1 ? ourText(locale, "bench.run1") : ourText(locale, "bench.runCount", { n });

export const dateWords = (locale: Locale, at: number) =>
  new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(at);

/** How long ago, in the history's short form; a week or more ago, the day. */
export function ageWords(locale: Locale, at: number, now: number): string {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 60) return `${Math.max(1, minutes)}m`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h`;
  if (minutes < 7 * 24 * 60) return `${Math.floor(minutes / (24 * 60))}d`;
  return new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en-US", { month: "short", day: "numeric" }).format(at);
}

export function Expired(props: { locale: Locale }) {
  const text = (key: TextKey) => ourText(props.locale, key);
  return (
    <div class="bench-alert" role="alert">
      <span>{text("bench.expired")}</span>
      <Button variant="outline" size="sm" onClick={() => window.location.reload()}>
        {text("bench.reload")}
      </Button>
    </div>
  );
}

/** Deletes a batch after the owner says so; a refusal keeps the dialog open with the server's reason. */
export function DeleteBatch(props: {
  locale: Locale;
  deps: ChatApiDeps;
  target: { id: string; runs: number } | null;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const text = (key: TextKey, values?: Record<string, number>) => ourText(props.locale, key, values);
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal<string | undefined>(undefined);
  const close = () => {
    setError(undefined);
    props.onClose();
  };
  const confirm = async () => {
    const id = props.target?.id;
    if (id === undefined) return;
    setPending(true);
    setError(undefined);
    try {
      await removeBatch(props.deps, id);
      close();
      props.onDeleted();
    } catch (caught) {
      setError(caught instanceof SessionExpired ? text("bench.expired") : reasonOf(caught));
    } finally {
      setPending(false);
    }
  };
  const runs = () => props.target?.runs ?? 0;
  return (
    <ConfirmDialog
      open={props.target !== null}
      title={text("bench.deleteTitle")}
      description={runs() === 1 ? text("bench.deleteOne") : text("bench.deleteBody", { n: runs() })}
      confirmLabel={text("bench.delete")}
      cancelLabel={text("bench.cancel")}
      tone="danger"
      initialFocus="cancel"
      pending={pending()}
      error={error()}
      onCancel={close}
      onConfirm={confirm}
    />
  );
}
