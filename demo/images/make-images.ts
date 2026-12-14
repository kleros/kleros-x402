/** Writes the image shop's pictures, bulb-lit.png and bulb-cracked.png, next to this file. */
import { writeFileSync } from "node:fs";
import { drawBulb, encodePng } from "./bulbs.ts";

for (const [name, lit] of [["bulb-lit.png", true], ["bulb-cracked.png", false]] as const) {
  const file = new URL(name, import.meta.url);
  writeFileSync(file, encodePng(drawBulb(lit)));
  console.log(`wrote ${file.pathname}`);
}
