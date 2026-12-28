// The one export of pi that this repository calls (k-ext-1): executor/pi-mcp-ext.ts runs inside the pi
// child, whose extension loader resolves this module to the running pi. pi is not a dependency here, so
// no copy in node_modules can be resolved in its place; this declaration only lets the type check pass.

declare module "@earendil-works/pi-coding-agent" {
  /**
   * pi's MCP support as an extension factory (pi `dist/extensions/mcp/index.d.ts:33-55`, `:76`).
   * `loadConfig` replaces pi's reader of `mcp.json`; the servers registered with
   * `pi.registerMcpServer` are connected beside the ones it returns.
   */
  export function createMcpExtension(options?: {
    loadConfig?: (ctx: unknown) => { servers: unknown[]; errors: string[] };
  }): (pi: unknown) => void | Promise<void>;
}
