import {Resvg} from "@resvg/resvg-js";
import fs from "node:fs";

// Export the approved artwork with its original margins for maskable icons.
const png = fs.readFileSync("monogram.png").toString("base64");
const source = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="1254" height="1254">
  <image width="1254" height="1254" xlink:href="data:image/png;base64,${png}"/>
</svg>`;
for (const value of [180,192,512]) {
  const icon = new Resvg(source, {fitTo:{mode:"width",value}});
  fs.writeFileSync("public/icon-"+value+".png",icon.render().asPng());
}
