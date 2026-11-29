import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { writeExtensionIcons } from "./generate-icons.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function runBuild() {
  writeExtensionIcons(path.join(root, "public", "icons"));

  console.log("1/4 Building Dashboard & Popup HTML apps...");
  await build({
    root,
    configFile: path.join(root, "vite.config.ts")
  });

  const scriptEntries = [
    {
      name: "Background Service Worker",
      entry: path.join(root, "src/background/index.ts"),
      fileName: "background.js",
      format: "es"
    },
    {
      name: "X Main-World Auto-Capture Hook",
      entry: path.join(root, "src/content/main-world.ts"),
      fileName: "content-main.js",
      format: "iife",
      globalName: "XFCMainHook"
    },
    {
      name: "X Isolated Shadow-DOM Floating Panel",
      entry: path.join(root, "src/content/isolated-world.tsx"),
      fileName: "content-isolated.js",
      format: "iife",
      globalName: "XFCIsolatedPanel"
    }
  ];

  for (let i = 0; i < scriptEntries.length; i++) {
    const item = scriptEntries[i];
    console.log(`${i + 2}/4 Building ${item.name} (${item.fileName})...`);
    await build({
      root,
      configFile: false,
      publicDir: false,
      plugins: [react(), tailwindcss()],
      define: {
        "process.env.NODE_ENV": JSON.stringify("production")
      },
      build: {
        outDir: "dist",
        emptyOutDir: false,
        sourcemap: false,
        lib: {
          entry: item.entry,
          name: item.globalName,
          formats: [item.format],
          fileName: () => item.fileName
        },
        rollupOptions: {
          output: {
            inlineDynamicImports: true
          }
        }
      }
    });
  }

  console.log("✅ Build complete! Load `dist/` as an unpacked extension in Chrome or Edge.");
}

runBuild().catch((error) => {
  console.error(error);
  process.exit(1);
});
