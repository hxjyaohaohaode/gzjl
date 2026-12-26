// Offline regeneration of public/yearbook/media/glass-v4.*.
// argv[2] is a checkout of bilalgursen/liquid-glass at the pinned revision.
// argv[3] is a separate scratch folder with the npm dependencies listed below.
// npm install --prefix <scratch> --ignore-scripts --no-audit --no-fund @ui-sdk/react@0.1.0-beta.13 @ui-sdk/core@0.1.0-beta.13 react@19.2.8 react-dom@19.2.8 tailwindcss@4.3.3 @tailwindcss/cli@4.3.3 esbuild@0.27.4
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const rev = "2107a389cc0afecacc98e94c3ebb935123eea4d9";
const source = resolve(process.argv[2]),
  work = resolve(process.argv[3]);
const dir = fileURLToPath(new URL(".", import.meta.url));
const media = resolve(dir, "../apps/web/public/yearbook/media");
const dep = createRequire(join(work, "package.json"));
const read = (file) => readFileSync(file, "utf8").replaceAll("\r\n", "\n");
const checkout = (file) =>
  execFileSync("git", ["-C", source, "show", rev + ":" + file], {
    encoding: "utf8",
  });
const modules = [
  "glass-action-button",
  "glass-slide-to-confirm",
  "glass-date-reel",
  "glass-layer",
  "glass-surface",
];
const helpers = [
  "dom-snapshot",
  "engine",
  "glass-adapt",
  "glass-gather",
  "glass-sweep",
  "glass-wave-model",
  "glass-wave-renderer",
];
mkdirSync(join(work, "kit"), { recursive: true });
for (const file of [
  ...modules.map((x) => x + ".tsx"),
  ...helpers.map((x) => x + ".ts"),
]) {
  let code = checkout("src/components/liquid-glass/" + file);
  if (file === "engine.ts") {
    // Software rasterizers may spend seconds compiling the optical shaders.
    // Keep the kit's own non-WebGL interaction on such devices.
    code = code
      .replace(
        "if (engine === undefined) engine = createEngine()",
        "if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return null; if (engine === undefined) engine = createEngine()",
      )
      .replace(
        "getContext('webgl2', { alpha:",
        "getContext('webgl2', { failIfMajorPerformanceCaveat: true, alpha:",
      );
  }
  if (file === "glass-slide-to-confirm.tsx") {
    // Retain the original springs on a tap or a single keyboard activation too.
    code = code
      .replace(
        "root.addEventListener('pointerdown', onDown)",
        `const activate = () => { if (usable()) { commit(); startLens(); wake() } }
    root.addEventListener('annual-open', activate)
    root.addEventListener('pointerdown', onDown)`,
      )
      .replace(
        "root.removeEventListener('pointerdown', onDown)",
        "root.removeEventListener('annual-open', activate);root.removeEventListener('pointerdown', onDown)",
      );
  }
  writeFileSync(join(work, "kit", file), code);
}
copyFileSync(join(dir, "yearbook-glass.jsx"), join(work, "mount.jsx"));
const build = dep("esbuild").buildSync({
  absWorkingDir: work,
  entryPoints: ["mount.jsx"],
  bundle: true,
  minify: true,
  format: "iife",
  globalName: "YearGlass",
  jsx: "automatic",
  target: "es2022",
  define: { "process.env.NODE_ENV": '"production"' },
  legalComments: "inline",
  banner: {
    js: "/*! Liquid Glass UI (MIT), local adapter. See lic.glass and lic.glass-deps. */",
  },
  metafile: true,
  outfile: join(media, "glass-v4.js"),
});
const inputs = new Set(
  Object.keys(build.metafile.inputs)
    .filter((x) => x.startsWith("node_modules/"))
    .map((x) =>
      x
        .split("/")
        .slice(1, x.includes("/@") ? 3 : 2)
        .join("/"),
    ),
);
inputs.add("tailwindcss");
const notices = [...inputs]
  .sort()
  .map(
    (name) => name + "\n" + read(join(work, "node_modules", name, "LICENSE")),
  );
writeFileSync(
  join(media, "lic.glass-deps"),
  notices
    .join("\n\n")
    .replace(/[ \t]+$/gm, "")
    .trimEnd() + "\n",
);
writeFileSync(
  join(work, "glass.css"),
  `@import "tailwindcss/theme.css" layer(theme);
@import "tailwindcss/utilities.css" source(none);
@source "./kit";
@source "./mount.jsx";
@custom-variant dark (&:where(.kit-night, .kit-night *));
`,
);
execFileSync(
  process.execPath,
  [
    join(work, "node_modules/@tailwindcss/cli/dist/index.mjs"),
    "-i",
    "glass.css",
    "-o",
    join(media, "glass-v4.css"),
    "--minify",
  ],
  { cwd: work, stdio: "inherit" },
);
