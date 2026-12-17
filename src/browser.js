// Owns the Chrome window the bot reads Archers Hub through.
//
// The bot starts an ordinary Chrome with its own profile folder (chrome-profile/)
// and talks to it over a localhost debugging port. You log in to Archers Hub in
// that window yourself; the cookies stay in the profile, so they survive bot
// restarts. Chrome stays open when the bot stops.
//
// When the session expires, the bot tries one thing on its own: clicking
// "Continue with Google", which signs straight back in while Google is still
// signed in inside that profile. It never types a password and never touches
// the Cloudflare check. If Cloudflare or Google wants a human, it reports that.
//
// "Hidden" means moved far off-screen, not minimized: the window still shows in
// the taskbar, but clicking it there shows nothing. Use `npm run browser` or the
// owner's /browser command to bring it back.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { log } from './log.js';

const LOGIN_TIMEOUT_MS = 90_000;
const TURNSTILE_WAIT_MS = 30_000;
// A cold Chrome start (after a reboot, or with a big profile) can take well
// over 20 seconds before its debugging port answers.
const CHROME_START_WAIT_MS = 60_000;
// One page load. A load that times out is tried once more before giving up.
const PAGE_LOAD_TIMEOUT_MS = 30_000;
// A static file on the site. Parking the tab here keeps the site's cookies
// usable for API calls without running any of its page scripts.
const PARK_PATH = '/Plugins/Inactivity.js';
// Window position far outside any screen, used to keep the window out of sight.
const OFFSCREEN = -32000;

export class BrowserSession {
  constructor({ chromePath, debugPort, profileDir, courseFinderUrl, hideWindow = true }) {
    this.chromePath = chromePath;
    this.debugPort = debugPort;
    this.profileDir = profileDir;
    this.courseFinderUrl = courseFinderUrl;
    this.origin = new URL(courseFinderUrl).origin;
    this.hide = hideWindow;
    this.needsHuman = false; // while true, the window stays on screen
    this.browser = null;
    this.page = null;
    this.connecting = null; // the connect in progress, shared by every caller
  }

  /**
   * Say whether a human must log in. True brings the window on screen (now if
   * Chrome is reachable, else as soon as it connects) and keeps it there;
   * false hides it again.
   */
  async setNeedsHuman(value) {
    this.needsHuman = value;
    if (value) await this.showWindow();
    else await this.hideWindow();
  }

  /** Move the window off-screen (if HIDE_BROWSER is on). Chrome keeps running normally. */
  async hideWindow() {
    if (!this.hide || this.needsHuman) return;
    await this.#setWindowBounds({ left: OFFSCREEN, top: OFFSCREEN });
  }

  /** Bring the window back on screen and to the front, e.g. so a human can log in. */
  async showWindow() {
    await this.#setWindowBounds({ left: 80, top: 60, width: 1200, height: 850 });
    await (await this.getPage()).bringToFront().catch(() => {});
  }

  async #setWindowBounds(bounds) {
    const page = await this.getPage();
    const cdp = await page.context().newCDPSession(page);
    try {
      const { windowId } = await cdp.send('Browser.getWindowForTarget');
      // Position can only be changed on a normal (not minimized/maximized) window.
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
      await cdp.send('Browser.setWindowBounds', { windowId, bounds });
    } finally {
      await cdp.detach().catch(() => {});
    }
  }

  /**
   * Connect to the bot's Chrome, starting it if it is not running. Callers
   * that arrive while a connect is in progress wait for that one, so Chrome is
   * never launched twice at once.
   */
  async connect() {
    if (this.browser?.isConnected()) return;
    this.connecting ??= this.#connect().finally(() => {
      this.connecting = null;
    });
    await this.connecting;
  }

  async #connect() {
    let browser = await this.#tryConnect();
    if (!browser) {
      this.#launchChrome();
      const deadline = Date.now() + CHROME_START_WAIT_MS;
      while (!browser && Date.now() < deadline) {
        await sleep(500);
        browser = await this.#tryConnect();
      }
      if (!browser) {
        throw new Error(`Could not reach Chrome on port ${this.debugPort} within ${CHROME_START_WAIT_MS / 1000}s`);
      }
    }
    browser.on('disconnected', () => {
      log.warn('Chrome disconnected; it will be reopened on the next check.');
      this.browser = null;
      this.page = null;
    });
    // Set before moving the window: that needs a page, which calls connect()
    // again and must find the browser already connected.
    this.browser = browser;
    log.info('Connected to the bot Chrome window.');
    if (this.needsHuman) {
      await this.showWindow().catch((err) => log.warn('Could not show the Chrome window:', err.message));
    } else if (this.hide) {
      await this.hideWindow().catch((err) => log.warn('Could not hide the Chrome window:', err.message));
    }
  }

  /** The tab the bot works in. Created once, reused after that. */
  async getPage() {
    await this.connect();
    if (this.page && !this.page.isClosed()) return this.page;
    const context = this.browser.contexts()[0];
    this.page =
      context.pages().find((p) => p.url().startsWith(this.origin)) ?? (await context.newPage());
    return this.page;
  }

  /**
   * A separate tab in the bot's window, for work that must run the site's own
   * page scripts (auto-enlist). The caller closes it. The main tab stays parked.
   */
  async newTab() {
    await this.connect();
    return this.browser.contexts()[0].newPage();
  }

  /** True when the tab is showing the Archers Hub login form. */
  async isOnLoginPage(page) {
    const url = new URL(page.url());
    if (url.origin !== this.origin) return false;
    const hasPassword = await page.locator('input[type="password"]').count();
    return hasPassword > 0;
  }

  /**
   * Make sure the tab is logged in, using `probe(page)` (a cheap API call that
   * returns true while the session works). Between checks the tab stays
   * "parked" on a plain static file of the site: same cookies, but none of the
   * site's page scripts run, so nothing in the page can log it out for being idle.
   * Returns { ok: true } or { ok: false, reason } when a human is needed.
   *
   * With { full: true } it skips the first probe and always loads the real
   * page (logging in again if that shows the login form). Used after the API
   * refused a search even though the quick probe still passed.
   *
   * A failure carries `human: true` when only a person can fix it (Google
   * wants a password or an account choice, or Cloudflare wants a human).
   * Other failures may pass on a retry. Showing the window is the caller's
   * call, through setNeedsHuman().
   *
   * Throws when Chrome or the site can't be reached at all; that is not a
   * login problem.
   */
  async ensureLoggedIn(probe, { full = false } = {}) {
    const page = await this.getPage();

    // While the window is on screen for a human, they may be signing in with
    // Google right now. Don't pull the tab away from them: just check whether
    // their login worked.
    if (this.needsHuman && safeUrl(page)?.hostname === 'accounts.google.com') {
      return (await probe(page))
        ? { ok: true }
        : { ok: false, reason: 'Waiting for the Google sign-in in the Chrome window to finish.' };
    }

    if (!full) {
      if (!page.url().startsWith(this.origin)) await this.#park(page);
      if (await probe(page)) return { ok: true };
    }

    // The API refused us (or a full check was asked for): load the real page
    // to see whether it is the login form. Loading it also renews the site's
    // session when only that part had lapsed.
    await this.#load(page, this.courseFinderUrl);
    if (await this.isOnLoginPage(page)) {
      log.warn('Archers Hub session expired. Trying "Continue with Google"...');
      const result = await this.#googleRelogin(page);
      if (!result.ok) {
        log.warn(`Automatic login failed: ${result.reason}`);
        return result;
      }
      log.info('Logged back in with Google.');
    }

    await this.#park(page);
    return (await probe(page))
      ? { ok: true }
      : { ok: false, reason: 'Logged in, but the Course Finder API still refuses requests.' };
  }

  /**
   * Make sure the tab is on the Archers Hub site, so in-page API calls carry
   * the session cookies. Parks it there if not; no request when it already is.
   */
  async ensureOnSite() {
    const page = await this.getPage();
    if (!page.url().startsWith(this.origin)) await this.#park(page);
  }

  async #park(page) {
    await this.#goto(page, `${this.origin}${PARK_PATH}`);
  }

  /** Load a page and give its scripts a moment to settle (e.g. redirect to the login form). */
  async #load(page, url) {
    await this.#goto(page, url);
    await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
  }

  /** page.goto, tried once more if the first load times out. */
  async #goto(page, url) {
    const options = { waitUntil: 'domcontentloaded', timeout: PAGE_LOAD_TIMEOUT_MS };
    try {
      await page.goto(url, options);
    } catch (err) {
      if (err?.name !== 'TimeoutError') throw err;
      log.warn(`Loading ${url} timed out; trying once more...`);
      await page.goto(url, options);
    }
  }

  async #googleRelogin(page) {
    // If the page has a Cloudflare Turnstile widget, give it time to pass on
    // its own. We never click it. If it stays unsolved, a human must log in.
    const turnstile = page.locator('input[name="cf-turnstile-response"]');
    if (await turnstile.count()) {
      const passed = await page
        .waitForFunction(
          () => document.querySelector('input[name="cf-turnstile-response"]')?.value?.length > 0,
          null,
          { timeout: TURNSTILE_WAIT_MS },
        )
        .then(() => true)
        .catch(() => false);
      if (!passed) return { ok: false, human: true, reason: 'The Cloudflare check did not pass on its own.' };
    }

    const googleButton = page.getByText('Continue with Google', { exact: false }).first();
    if (!(await googleButton.count())) {
      return { ok: false, reason: 'Could not find the "Continue with Google" button.' };
    }

    // Google may open in a popup or in the same tab.
    const popupPromise = page.context().waitForEvent('page', { timeout: 10_000 }).catch(() => null);
    await googleButton.click();
    const popup = await popupPromise;
    const googlePage = popup ?? page;

    const deadline = Date.now() + LOGIN_TIMEOUT_MS;
    let clickedAccount = false;
    while (Date.now() < deadline) {
      await sleep(1500);
      if (popup && popup.isClosed()) break; // popup flow finished
      const url = safeUrl(googlePage);
      if (!url) break;

      if (url.hostname === 'accounts.google.com') {
        // An account chooser with one signed-in account: pick it.
        const accounts = googlePage.locator('[data-identifier]');
        const count = await accounts.count().catch(() => 0);
        if (count === 1 && !clickedAccount) {
          await accounts.first().click().catch(() => {});
          clickedAccount = true;
          continue;
        }
        if (count > 1) {
          return { ok: false, human: true, reason: 'Google is asking which account to use.' };
        }
        const wantsPassword = await googlePage.locator('input[type="password"]').count().catch(() => 0);
        if (wantsPassword) {
          return { ok: false, human: true, reason: 'Google wants the password again (Google session expired).' };
        }
        continue; // consent screen or redirect in progress
      }

      if (url.origin === this.origin && !popup) break; // back on Archers Hub
    }

    // Check where we ended up.
    if (popup && !popup.isClosed()) await popup.close().catch(() => {});
    await this.#load(page, this.courseFinderUrl);
    if (await this.isOnLoginPage(page)) {
      return { ok: false, reason: 'Still on the login page after trying Google.' };
    }
    return { ok: true };
  }

  async #tryConnect() {
    try {
      return await chromium.connectOverCDP(`http://127.0.0.1:${this.debugPort}`, { timeout: 3000 });
    } catch {
      return null;
    }
  }

  #launchChrome() {
    if (!fs.existsSync(this.chromePath)) {
      throw new Error(`Chrome not found at ${this.chromePath}. Set CHROME_PATH in .env.`);
    }
    fs.mkdirSync(this.profileDir, { recursive: true });
    log.info('Starting the bot Chrome window...');
    const child = spawn(
      this.chromePath,
      [
        `--user-data-dir=${this.profileDir}`,
        `--remote-debugging-port=${this.debugPort}`,
        '--remote-debugging-address=127.0.0.1',
        '--no-first-run',
        '--no-default-browser-check',
        ...(this.hide && !this.needsHuman ? [`--window-position=${OFFSCREEN},${OFFSCREEN}`] : []),
        this.courseFinderUrl,
      ],
      { detached: true, stdio: 'ignore' },
    );
    child.unref();
  }
}

function safeUrl(page) {
  try {
    return page.isClosed() ? null : new URL(page.url());
  } catch {
    return null;
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
