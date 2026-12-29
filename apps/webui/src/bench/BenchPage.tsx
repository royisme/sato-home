// The Workbench (k-bench-2): `#/bench` is the New run form and history, `#/bench/<batch>` one batch,
// `#/bench/<a>/<b>` two batches.
//
// Callers: `App.tsx`.
import { Match, Show, Switch } from "solid-js";
import type { ChatApiDeps } from "../api";
import type { Locale } from "../text";
import { BenchBatchPage } from "./BenchBatch";
import { BenchCompare } from "./BenchCompare";
import { BenchHome } from "./BenchHome";

export function BenchPage(props: { locale: Locale; deps: ChatApiDeps; first: string | null; second: string | null }) {
  return (
    <Switch fallback={<BenchHome locale={props.locale} deps={props.deps} />}>
      <Match when={props.first !== null && props.second !== null}>
        <BenchCompare locale={props.locale} deps={props.deps} a={props.first ?? ""} b={props.second ?? ""} />
      </Match>
      <Match when={props.first} keyed>
        {(id) => (
          <Show when={id}>
            <BenchBatchPage locale={props.locale} deps={props.deps} id={id} />
          </Show>
        )}
      </Match>
    </Switch>
  );
}
