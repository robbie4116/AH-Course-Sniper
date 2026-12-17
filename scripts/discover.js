// One-time helper: records how the Course Finder loads its results, so the
// reader in src/courseFinder.js can be written to match.
//
// 1. Run `npm run discover`. The bot Chrome window opens.
// 2. Log in there if needed, open the Course Finder, and search for one course
//    (e.g. GERIZAL). Scroll the results once.
// 3. Come back to this terminal and press Enter.
//
// Output goes to discovery/ (git-ignored). Cookies and auth headers are left out.

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { browserConfig, ROOT } from '../src/config.js';
import { BrowserSession } from '../src/browser.js';

const MAX_BODY = 300_000;
const outDir = path.join(ROOT, 'discovery');
fs.mkdirSync(outDir, { recursive: true });
const netFile = path.join(outDir, 'network.jsonl');
fs.writeFileSync(netFile, '');

const config = browserConfig();
const session = new BrowserSession(config);
await session.connect();
const context = session.browser.contexts()[0];
const origin = new URL(config.courseFinderUrl).origin;

const SECRET_HEADERS = /^(cookie|set-cookie|authorization|x-csrf-token|x-xsrf-token)$/i;
const clean = (headers) => Object.fromEntries(Object.entries(headers).filter(([k]) => !SECRET_HEADERS.test(k)));

let count = 0;
function watchPage(page) {
  page.on('response', async (response) => {
    const request = response.request();
    if (!request.url().startsWith(origin)) return;
    if (!['xhr', 'fetch', 'document'].includes(request.resourceType())) return;
    let body = '';
    try {
      body = (await response.text()).slice(0, MAX_BODY);
    } catch {
      body = '(no body)';
    }
    const entry = {
      time: new Date().toISOString(),
      type: request.resourceType(),
      method: request.method(),
      url: request.url(),
      requestHeaders: clean(request.headers()),
      postData: request.postData()?.slice(0, 5000) ?? null,
      status: response.status(),
      responseHeaders: clean(response.headers()),
      body,
    };
    fs.appendFileSync(netFile, `${JSON.stringify(entry)}\n`);
    count += 1;
    console.log(`  recorded ${request.method()} ${request.url()} (${response.status()})`);
  });
}
context.pages().forEach(watchPage);
context.on('page', watchPage);

console.log('\nRecording. In the bot Chrome window: log in, open the Course Finder, search one course.');
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
await rl.question('Press Enter here when the results are showing... ');
rl.close();

const page = context.pages().find((p) => p.url().startsWith(origin));
if (page) {
  fs.writeFileSync(path.join(outDir, 'page.html'), await page.content());
  await page.screenshot({ path: path.join(outDir, 'page.png'), fullPage: true });
  fs.writeFileSync(path.join(outDir, 'page-url.txt'), page.url());
}
console.log(`\nSaved ${count} requests and the page to ${outDir}. Tell Claude it's done.`);
process.exit(0);
