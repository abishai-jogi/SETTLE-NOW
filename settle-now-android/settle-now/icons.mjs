import {Resvg} from "@resvg/resvg-js";
import fs from "node:fs";
for (const value of [180,192,512]) {
  const icon = new Resvg(fs.readFileSync("public/mark.svg"), {fitTo:{mode:"width",value}});
  fs.writeFileSync("public/icon-"+value+".png",icon.render().asPng());
}