// `bun src/main.ts`: the service with its UI read from ui/dist (or HELLO_UI_DIR).
import { fileURLToPath } from "node:url";

import { start } from "./server";
import { readUi } from "./ui";

await start(readUi(process.env.HELLO_UI_DIR ?? fileURLToPath(new URL("../ui/dist", import.meta.url))));
