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
  "glass-dropdown-menu",
  "glass-popup",
  "glass-tab-bar",
  "glass-lens",
  "glass-layer",
  "glass-surface",
];
const helpers = [
  "dom-snapshot",
  "engine",
  "glass-adapt",
  "glass-gather",
  "glass-sweep",
  "glass-tab-bar-motion",
  "glass-wave-model",
  "glass-wave-renderer",
];
mkdirSync(join(work, "kit"), { recursive: true });
copyFileSync(join(dir, "yearbook-material.js"), join(work, "yearbook-material.js"));
for (const file of [...modules.map((x) => x + ".tsx"), ...helpers.map((x) => x + ".ts")]) {
  let code = checkout("src/components/liquid-glass/" + file);
  if (file === "engine.ts") {
    // Some D3D drivers need tens of seconds for a cold frame shader. The
    // component springs keep running against the same measured lenses. Only
    // their painter changes when the asynchronous program is ready.
    code =
      'import { paintMaterial, softwareGlass } from "../yearbook-material"\n' +
      code
        .replace("const LAST = [EVERY, EVERY & ~FACED]", "const LAST: number[] = []")
        // On Intel's D3D driver, linking the FRAME variant can also block the
        // destruction of an iframe long after a menu closes. Do not enqueue it.
        // The cheaper refraction, droplets, Sweep and control springs stay live.
        .replace(
          "const beside = gl.getExtension('KHR_parallel_shader_compile')",
          `const beside = gl.getExtension('KHR_parallel_shader_compile')
         const slowFrames = !!info && /Intel.*(?:Direct3D|D3D)/i.test(gl.getParameter(info.UNMASKED_RENDERER_WEBGL))
         if (!beside) return null`,
        )
        .replace(
          "if (later) return announce(need)",
          "if (slowFrames && (need & FACED)) return\n    if (later) return announce(need)",
        )
        .replace("if (comesWithPage(v)) early.set", "if (!slowFrames && comesWithPage(v)) early.set")
        .replace(
          "const unit = m.unit\n    const r = m.refraction",
          `
        if (slowFrames && (m.frame || m.face || m.blob || m.refraction?.tab)) {
          on.sent.length=0
          on.clear=false
          paintMaterial(v,m)
          return
        }
        const unit = m.unit
        const r = m.refraction`,
        )
        .replace(
          "if (!p) break\n      take(p)",
          "if (!p) break\n      if (beside && !compiled(p.started))return undefined\n      take(p)",
        )
        .replace(
          "const draw = (v: GlassView, refresh:",
          `
        const waitingOnShader = new WeakSet<GlassView>()
        const draw = (v: GlassView, refresh:`,
        )
        .replace(
          "if (!into) return giveUp",
          `
        if (into === undefined) {
          paintMaterial(v,m)
          if (!waitingOnShader.has(v)) {
            waitingOnShader.add(v)
            setTimeout(()=>{
              waitingOnShader.delete(v)
              if(!views.has(v) || !v.visible || dead)return
              on.sent.length=0
              v.repaint=true
              wake()
            },150)
          }
          return
        }
        if (!into) return giveUp`,
        )
        // WinCairo can report WebGL2 support but lose the context on first paint.
        // Use the kit's CSS surface and our DOM refraction on that port. On other
        // platforms avoid compiling the entire refraction engine on CPU renderers.
        .replace(
          "const glCanvas = document.createElement('canvas')",
          `
        if (!window.WebGL2RenderingContext ||
          (/Win/.test(navigator.platform) && /AppleWebKit/.test(navigator.userAgent) && !/Chrome|Chromium/.test(navigator.userAgent))) return null
        const glCanvas = document.createElement('canvas')`,
        )
        .replace(
          "if (!gl) return null\n  const compile",
          `if (!gl || gl.isContextLost()) return null
        const info = gl.getExtension('WEBGL_debug_renderer_info')
        if (info && /swiftshader|llvmpipe|software|basic render/i.test(gl.getParameter(info.UNMASKED_RENDERER_WEBGL))) {
          gl.getExtension('WEBGL_lose_context')?.loseContext()
          return null
        }
        const compile`,
        )
        .replace(
          "if (engine === undefined) engine = createEngine()",
          "if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return null; if (engine === undefined) engine = createEngine() ?? softwareGlass()",
        )
        .replace(
          "getContext('webgl2', { alpha:",
          "getContext('webgl2', { failIfMajorPerformanceCaveat: true, alpha:",
        );
  }
  if (file === "glass-wave-renderer.ts") {
    // Sweep has its own context. Decline GPU emulation here too, so the
    // kit plays its animated band instead of blocking on software shaders.
    code = code.replace(
      "const gl = canvas.getContext('webgl2', {",
      "const gl = canvas.getContext('webgl2', {failIfMajorPerformanceCaveat:true,",
    );
  }
  if (file === "glass-action-button.tsx") {
    // Keep one live lens across idle, merge and the wave. The invisible sizer
    // and status announcements stay in the DOM, outside the glass artwork.
    code = code
      .replace("tint={tint} droplet={state", 'tint={state === "idle" ? tint : 0.055} droplet={state')
      .replace(
        "aria-hidden className={`relative -m-4",
        'aria-hidden data-glass-label="" className={`relative -m-4',
      );
    if (!code.includes("0.055} droplet") || !code.includes("data-glass-label"))
      throw Error("Action lens hook missing");
  }
  if (file === "glass-date-reel.tsx") {
    // Keep successive animation timestamps on one clock. Resetting the time
    // origin to performance.now() every frame can freeze all drums under load.
    // Distinct lead-in and glide for each drum. Fire from the solver's rest
    // state, never from an assumed wall-clock animation duration.
    // The report already mounts the active scene. The calendar crops its
    // drums to the paper face, which can leave < 50% in the observer's box.
    code = code
      .replace(
        /const io = new IntersectionObserver\([\s\S]*?io.disconnect\(\)/,
        "const play=requestAnimationFrame(()=>{",
      )
      .replace(
        /reels.wake\(\)\s*\},\s*\{ threshold: 0.5 \},[\s\S]*?return \(\) => io.disconnect\(\)/,
        "reels.wake()});return ()=>cancelAnimationFrame(play)",
      )
      .replace("if (Math.abs(left) < 0.002)", "if (Math.abs(left) < 0.009)")
      .replace(
        "reel.wait = order * DATE_REEL.stagger + DATE_REEL.reveal.turn",
        "reel.wait = .39 + order * .105",
      )
      .replace(
        "reel.rate = DATE_REEL.friction\n          reel.wait",
        "reel.rate = Math.log(Math.abs(to-from)/.002)/(1.02 + order*.117)\n          reel.wait",
      )
      .replace(
        "if (moving) this.wake()",
        `if (moving) this.raf=requestAnimationFrame(this.frame)
    else if (this.reels.size === 3 && [...this.reels.values()].every(r=>r.motion === "rest")) {
      this.reels.get("day")?.el?.dispatchEvent(new Event("annual-date-landed", {bubbles:true}))
    }`,
      );
    if (
      !code.includes("cancelAnimationFrame(play)") ||
      !code.includes("annual-date-landed") ||
      !code.includes("Math.abs(to-from)")
    )
      throw Error("Date reel hook missing");
  }
  if (file === "glass-popup.tsx") {
    // The invitation has a saturated sky, not a white document behind it.
    // Retain the kit's complete morph. Give its clear control just a glint,
    // and the larger reading surface a separate, deeper glass colour.
    code = code
      .replace("const TINT = 0.6", "const TINT = 0.07")
      .replace(
        "const s = engine.resolveColor(surfaceColorOf(host.parentElement))",
        "const s = engine.resolveColor(getComputedStyle(host).getPropertyValue('--sky-color').trim() || surfaceColorOf(host.parentElement))",
      )
      .replace("cardTint = light ? [1, 1, 1] : dark.rgb", "cardTint = light ? [1, 1, 1] : [.08,.19,.5]")
      .replace("cardCover = light ? CARD.tint : dark.tint", "cardCover = light ? CARD.tint : .68")
      .replace("blur: 10.25, frostMix: 0.89", "blur: 5.25, frostMix: 0.78");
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
// Preserve the notices for the physics port that esbuild strips from source comments.
const tabLicense = read(join(work, "kit/glass-tab-bar-motion.ts"))
  .split("import {")[0]
  .split("\n")
  .filter((line) => line.startsWith("//   "))
  .map((line) => line.slice(5))
  .join("\n");

const notices = [...inputs]
  .sort()
  .map((name) => name + "\n" + read(join(work, "node_modules", name, "LICENSE")));
writeFileSync(
  join(media, "lic.glass-deps"),
  [...notices, "Glass Tab Bar\n" + tabLicense]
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
