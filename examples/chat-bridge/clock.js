/** the time for cooldowns and limits, which --clock FILE replaces in tests */
import { loadFile } from 'std';

let clockFile = null;

/* Waits for a reply stay on the real clock */
export const setClock = file => (clockFile = file);

/* ms: the file of --clock (unix seconds) when it holds one */
export const now = () => (clockFile && +loadFile(clockFile) * 1000) || Date.now();

export const unixNow = () => Math.floor(now() / 1000);
