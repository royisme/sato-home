// homeAgent WebUI build configuration (k-webui-own): SolidJS 2 + Tailwind CSS v4 served under /webui/.
import solid from "@solidjs/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  base: "/webui/",
  plugins: [solid(), tailwindcss()],
  resolve: { dedupe: ["solid-js", "@solidjs/web"] },
  build: { outDir: "dist", emptyOutDir: true },
  test: { environment: "node" },
});
