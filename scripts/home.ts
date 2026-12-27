import { writeFileSync } from "node:fs";
import { home } from "../src/views.ts";

writeFileSync("resources/public/index.html", home());
