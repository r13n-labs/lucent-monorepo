#!/usr/bin/env node
/**
 * metal-fx@1.0.4 patches:
 * 1) Ignore stale IntersectionObserver callbacks after React Strict Mode remounts.
 * 2) Scope webglcontextlost to the canvas that fired it (Strict Mode teardown
 *    otherwise poisons the next shared renderer).
 * 3) Recreate the shared renderer when the previous one is context-lost.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** @type {{ file: string, patches: { id: string, needle: string, replacement: string }[] }[]} */
const targets = [
  {
    file: join(root, "node_modules/metal-fx/dist/index.es.js"),
    patches: [
      {
        id: "io-stale",
        needle: `return typeof IntersectionObserver < "u" && (U = new IntersectionObserver(
      (R) => {
        const O = k.current;
        if (O)
          for (const V of R) Bt(O, V.isIntersecting);
      },
      { rootMargin: "64px" }
    ), U.observe(g)), k.current && N.current && (de.set(k.current, { handles: N.current, themeRef: D }), zt(k.current)), () => {
      K.disconnect(), U == null || U.disconnect(), I !== 0 && cancelAnimationFrame(I);`,
        replacement: `let ioActive = !0;
    return typeof IntersectionObserver < "u" && (U = new IntersectionObserver(
      (R) => {
        if (!ioActive) return;
        const O = k.current;
        if (O)
          for (const V of R) Bt(O, V.isIntersecting);
      },
      { rootMargin: "64px" }
    ), U.observe(g), k.current && Bt(k.current, !0)), k.current && N.current && (de.set(k.current, { handles: N.current, themeRef: D }), zt(k.current)), () => {
      ioActive = !1, K.disconnect(), U == null || U.disconnect(), I !== 0 && cancelAnimationFrame(I);`,
      },
      {
        id: "contextlost-canvas",
        needle: `const { program: a, buffer: s, uniforms: d } = ke(r), l = (u) => {
    u.preventDefault(), i && (i.contextLost = !0);
  }, c = () => {
    if (!i) return;`,
        replacement: `const { program: a, buffer: s, uniforms: d } = ke(r), l = (u) => {
    u.preventDefault(), i && i.glCanvas === o && (i.contextLost = !0);
  }, c = () => {
    if (!i || i.glCanvas !== o) return;`,
      },
      {
        id: "et-recover",
        needle: `function et() {
  if (i) return i;`,
        replacement: `function et() {
  if (i) {
    if (!i.contextLost) return i;
    i = null;
  }`,
      },
    ],
  },
  {
    file: join(root, "node_modules/metal-fx/dist/index.cjs.js"),
    patches: [
      {
        id: "io-stale",
        needle: `typeof IntersectionObserver<"u"&&(X=new IntersectionObserver(R=>{const P=k.current;if(P)for(const j of R)Nt(P,j.isIntersecting)},{rootMargin:"64px"}),X.observe(g)),k.current&&W.current&&(ce.set(k.current,{handles:W.current,themeRef:B}),$t(k.current)),()=>{Y.disconnect(),X==null||X.disconnect(),O!==0&&cancelAnimationFrame(O);`,
        replacement: `let ioActive=!0;typeof IntersectionObserver<"u"&&(X=new IntersectionObserver(R=>{if(!ioActive)return;const P=k.current;if(P)for(const j of R)Nt(P,j.isIntersecting)},{rootMargin:"64px"}),X.observe(g),k.current&&Nt(k.current,!0)),k.current&&W.current&&(ce.set(k.current,{handles:W.current,themeRef:B}),$t(k.current)),()=>{ioActive=!1,Y.disconnect(),X==null||X.disconnect(),O!==0&&cancelAnimationFrame(O);`,
      },
      {
        id: "contextlost-canvas",
        needle: `const{program:r,buffer:s,uniforms:d}=Ee(a),l=u=>{u.preventDefault(),i&&(i.contextLost=!0)},c=()=>{if(!i)return;`,
        replacement: `const{program:r,buffer:s,uniforms:d}=Ee(a),l=u=>{u.preventDefault(),i&&i.glCanvas===o&&(i.contextLost=!0)},c=()=>{if(!i||i.glCanvas!==o)return;`,
      },
      {
        id: "et-recover",
        needle: `function Ze(){if(i)return i;`,
        replacement: `function Ze(){if(i){if(!i.contextLost)return i;i=null}`,
      },
    ],
  },
];

for (const { file, patches } of targets) {
  if (!existsSync(file)) {
    console.warn(`patch-metal-fx: skip missing ${file}`);
    continue;
  }
  let source = readFileSync(file, "utf8");
  for (const patch of patches) {
    if (source.includes(patch.replacement) || source.includes(patch.replacement.slice(0, 40))) {
      // Heuristic: already applied if distinctive fragment present
      if (
        (patch.id === "io-stale" && source.includes("ioActive")) ||
        (patch.id === "contextlost-canvas" && source.includes("i.glCanvas === o")) ||
        (patch.id === "contextlost-canvas" && source.includes("i.glCanvas===o")) ||
        (patch.id === "et-recover" && source.includes("!i.contextLost) return i")) ||
        (patch.id === "et-recover" && source.includes("!i.contextLost)return i"))
      ) {
        console.log(`patch-metal-fx: already applied ${patch.id} (${file})`);
        continue;
      }
    }
    if (!source.includes(patch.needle)) {
      console.warn(`patch-metal-fx: needle not found for ${patch.id} (${file})`);
      continue;
    }
    source = source.replace(patch.needle, patch.replacement);
    console.log(`patch-metal-fx: applied ${patch.id} (${file})`);
  }
  writeFileSync(file, source);
}
