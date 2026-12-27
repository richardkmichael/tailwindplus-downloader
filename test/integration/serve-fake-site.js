// Runs the stand-in for the TailwindPlus site on its own, for testing the install scripts in site/.
// Prints its URL, and serves until it is stopped.

import { startFakeSite } from './fake-site.js';

const site = await startFakeSite();
process.stdout.write(`${site.url}\n`);
