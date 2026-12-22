/** The service worker: registers every listener at once, then loads the stored state. */

import { App } from "./sw/app.js";

void new App(chrome).listen();
