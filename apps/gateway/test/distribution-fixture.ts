// Test helpers for the distribution seam (k-public-export-1). Both builds run the same tests; a test of the private
// distribution's own route (its subscription pricing, endpoint or wire protocol) has nothing to prove in a build
// without that route, so it is declared with `privateRouteTest` and skipped there. The public defaults are proved
// by `config/distribution.test.ts`.
import { test } from "bun:test";
import { DISTRIBUTION } from "../src/config/distribution";

/** `test` in a build with the private route, a skipped test elsewhere. */
export const privateRouteTest = test.skipIf(DISTRIBUTION.subscriptionProvider === undefined);
