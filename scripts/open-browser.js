// Shows the bot's Chrome window (its own profile) so you can log in to Archers Hub.
// Starts Chrome if it isn't running. The bot hides the window again once it
// confirms the login (or on its next start).
import { browserConfig } from '../src/config.js';
import { BrowserSession } from '../src/browser.js';

const session = new BrowserSession({ ...browserConfig(), hideWindow: false });
await session.connect();
await session.showWindow();
console.log('The bot Chrome window is on screen. Log in to Archers Hub there with "Continue with Google".');
console.log('You can close this terminal; the window stays open.');
process.exit(0);
