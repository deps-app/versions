import { writeFileSync } from "node:fs";
import { home } from "../src/views.ts";

writeFileSync("public/index.html", home());
