import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

function compressedAssets(): Plugin {
  return {
    name: "precompress-static-assets",
    apply: "build",
    enforce: "post",
    // Vite finalizes preload dependencies after generateBundle. Compress the
    // bytes actually served by Fastify, never an intermediate chunk object.
    async writeBundle(options, bundle) {
      if (!options.dir) throw new Error("Missing static asset output directory");
      for (const item of Object.values(bundle)) {
        if (!/^assets\/.+\.(js|css|svg)$/.test(item.fileName)) continue;
        const path = resolve(options.dir, item.fileName);
        const bytes = await readFile(path);
        if (bytes.length < 1024) continue;
        await Promise.all([
          writeFile(path + ".br", brotliCompressSync(bytes, {
            params: { [constants.BROTLI_PARAM_QUALITY]: 7 },
          })),
          writeFile(path + ".gz", gzipSync(bytes, { level: 9 })),
        ]);
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), compressedAssets()],
  // The project canvas is lazy-loaded well into the E2E suite. Pre-bundle its
  // runtime so Vite does not invalidate already-open browser modules when the
  // first canvas is visited.
  optimizeDeps: {
    include: ["@xyflow/react"],
  },
  server: {
    port: 5_173,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://localhost:3000",
        changeOrigin: false,
        ws: true,
      },
      "/healthz": {
        target: "http://localhost:3000",
        changeOrigin: false,
      },
      "/readyz": {
        target: "http://localhost:3000",
        changeOrigin: false,
      },
    },
  },
  build: {
    sourcemap: true,
    target: "es2022",
    // Keep the browser's cache units aligned with stable product capabilities.
    // Vite 8 uses Rolldown's native code-splitting API; this deliberately avoids
    // the deprecated Rollup `manualChunks` compatibility layer.
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "react-runtime",
              test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
              priority: 50,
            },
            {
              name: "routing",
              test: /[\\/]node_modules[\\/]react-router(?:-dom)?[\\/]/,
              priority: 40,
            },
            {
              name: "data-client",
              test: /[\\/]node_modules[\\/]@tanstack[\\/]/,
              priority: 40,
            },
            {
              name: "ui-foundations",
              test: /[\\/]node_modules[\\/](?:tailwind-merge|class-variance-authority|clsx)[\\/]/,
              priority: 30,
            },
            {
              name: "motion",
              test: /[\\/]node_modules[\\/](?:motion|framer-motion)[\\/]/,
              priority: 30,
            },
            {
              name: "canvas-flow",
              test: /[\\/]node_modules[\\/]@xyflow[\\/]/,
              priority: 30,
            },
            // ECharts intentionally has no manual group here. The analytics
            // renderer is already loaded through React.lazy; splitting the
            // engine's mutually-dependent class modules by an arbitrary size
            // boundary can execute a subclass before its base class exists.
            // Let Rolldown preserve the dependency graph of that lazy subtree.
          ],
        },
      },
    },
  },
});
