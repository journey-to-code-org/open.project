// Writes React typings (x.d.zb.ts) next to each .zb component in src/zubra, from `zubra compile --emit dts
// --framework react`. The build plugin runs with dts: false, so these checked-in files are the only typings;
// zubra-types.test.ts fails when one is out of date. Run: npm run zubra:types -w @open-project/web
import { execFileSync } from "node:child_process";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const ZUBRA_DIR = fileURLToPath(new URL("../src/zubra/", import.meta.url));

/** Each component in src/zubra, with the typings the compiler writes for React. */
export function reactTypings(): { file: string; dts: string }[] {
  return readdirSync(ZUBRA_DIR)
    .filter((name) => name.endsWith(".zb"))
    .sort()
    .map((name) => ({
      file: join(ZUBRA_DIR, name.replace(/\.zb$/, ".d.zb.ts")),
      dts: execFileSync("npx", ["--no-install", "zubra", "compile", join(ZUBRA_DIR, name), "--emit", "dts", "--framework", "react"], { encoding: "utf8" }),
    }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const { file, dts } of reactTypings()) {
    writeFileSync(file, dts);
    console.log(`wrote ${file}`);
  }
}
