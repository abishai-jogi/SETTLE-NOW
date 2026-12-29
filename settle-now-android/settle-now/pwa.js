import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";

export default function pwa() {
  return {
    name: "settle-offline-shell", apply:"build", enforce:"post",
    generateBundle(_, bundle) {
      const worker = readFileSync("worker.js","utf8");
      const hash = createHash("sha256").update(worker);
      const files = Object.keys(bundle).filter(f => f === "index.html" || f.startsWith("assets/"));
      for (const f of files) hash.update(bundle[f].code ?? bundle[f].source);
      for (const f of readdirSync("public").filter(f => /^(icon-\d+.png|mark.svg|manifest.webmanifest)$/.test(f))) {
        hash.update(readFileSync("public/"+f));
        files.push(f);
      }
      const shell = JSON.stringify(files.map(f => "/"+f));
      this.emitFile({type:"asset",fileName:"sw.js",source:
        'const SHELL='+shell+', VERSION="'+hash.digest("hex")+'";\n'+worker});
    }
  };
}