import css from "./app.css?url";
import script from "./report.js?url";
import { createWorker } from "./index.ts";

export default createWorker({ css, script });
