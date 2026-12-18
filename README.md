# AH Course Sniper

A Discord bot that checks the DLSU Archers Hub Course Finder and pings people
when a full class section gets an open slot. It can be in several servers.

- Each server picks one bot channel with `/setup`. Commands work only there, and
  that server's alerts are posted there with @mentions.
- Everyone keeps their own watchlist with `/watch`. The cap is 10 per person,
  counted across all servers.
- Each check round searches every watched course **once**, however many people
  or servers watch it, every ~90 seconds.
- It reads Archers Hub through a Chrome window with its own profile, kept
  off-screen. You log in there yourself, once. If the session expires, the bot
  clicks "Continue with Google" on its own. It pings you (and brings the window
  back on screen) right away only when Google or Cloudflare needs a person.
  Other trouble, such as Chrome starting slowly or a page timing out, is
  retried quietly. You get pinged only if it fails 3 checks in a row (a few minutes).

## Setup

### 1. Install
```powershell
git clone https://github.com/robbie4116/AH-Course-Sniper.git
cd AH-Course-Sniper
npm ci
```

### 2. Create `.env`
Copy the example and fill in your own Discord settings. You need Windows, Google Chrome, and Node.js 20 or later.

`powershell
Copy-Item .env.example .env
``n
Never share `.env`. It is git-ignored.

### 3. Lock the bot to your invites
In the Developer Portal, open **Bot** and turn **Public Bot** off. Then only you
can add it to servers. Every server's searches run on your Archers Hub account.

### 4. Register the slash commands
```powershell
npm run register
```
The commands are registered for every server the bot is in. A server added
later gets them automatically. Run this again only after changing
`src/commands.js`.

### 5. Log in once
```powershell
npm run browser
```
This brings the bot's Chrome window on screen. Log in there with
**Continue with Google**, then leave it open. The bot moves it off-screen when it
starts.

The bot reads the Course Finder's JSON API from that window. Between checks it
parks the tab on a plain static file from the site, so the site's page scripts
(including any idle logout) don't run. If the site changes, `npm run discover`
records its requests again so the reader can be updated.

### 6. Run the bot
```powershell
npm start
```
In each server, a member with **Manage Server** runs `/setup channel:#slot-alerts`.

### Adding it to a friend's server
Open the same invite link (OAuth2 → URL Generator: `bot` and
`applications.commands`, with View Channels, Send Messages and Embed Links). Pick their server;
you need Manage Server there, or they add it with your link. Then someone with
Manage Server runs `/setup` there. If the bot is removed from a server, that
server's watches are deleted.

## Commands
| Command | What it does |
|---|---|
| `/setup channel` | Picks this server's bot channel (needs Manage Server). |
| `/watch course [section]` | Watch a section (e.g. `S11`), or any section if left empty. |
| `/unwatch watch` | Stop watching one. |
| `/mywatches` | Your list in this server, and your total against the cap. |
| `/sections course` | Current sections and open slots for a course. |
| `/status` | Login state, last check, watches in this server. |
| `/help` | How the bot works. Works in any channel, even before `/setup`. |
| `/preview` | **Owner only.** Shows one of every message, privately, so you can see how they look. |
| `/browser show\|hide` | **Owner only.** Brings the bot's Chrome window on screen, or hides it again. |
| `/autoenlist add\|remove\|list\|mode\|test\|resume` | **Owner only.** Enlists you automatically when a target section opens. See below. |

The `course` box suggests every course offered this term, from the course list
the bot already loads from the Course Finder (refreshed every 6 hours). Typing
filters that list on your PC, so it sends nothing to Archers Hub. For the first
few seconds after startup, before the list has loaded, it suggests the GE and
LC courses only. A code that isn't suggested can still be typed in full.

### Added and removed sections
The bot remembers which sections each watched course had (`sections` in
`data/state.json`), so it notices when Archers Hub adds or takes one down.
- **Added:** a whole-course watch already covers it. Its first open-slot ping
  is marked 🆕 New. A new section that starts full pings once a seat opens.
- **Removed:** after a section is missing for 3 checks in a row (about 5
  minutes), the bot posts a notice. Whole-course watchers are told and keep
  their watch. A watch on just that section is deleted, and its owner is told.
- An empty section list is ignored (it could be a glitch). If none of the
  remembered sections are listed any more, e.g. at a new term, the bot starts
  over for that course without announcing anything.

Messages are embeds (cards with a colored bar). Results are public, so everyone
in the channel sees them. Mistakes are small red cards visible only to the person
who made them: a wrong course code or section, a duplicate, the watch limit, or
using a command in the wrong channel. Slot alerts put the @mentions in the text
line above the card, because mentions inside an embed don't ping.

All wording and embeds are in `src/messages.js`. After changing them, restart the
bot and run `/preview`. `npm run preview` prints the raw embed data in the terminal.

To check courses from the terminal, without Discord:
```powershell
npm run try -- GERIZAL LCFILIA
```

## Auto-enlist (owner only)
Only the bot owner (`OWNER_USER_ID`) can use `/autoenlist`. It uses the owner's
Archers Hub login, and nobody else's `/watch` can trigger it.

- `/autoenlist add course sections` sets a target: a course and the sections
  you would take, best first, e.g. `GERIZAL` + `S11, S13`. Getting your first
  choice ends the target. Getting a lower one keeps you there and keeps trying
  only for the ones above it, never below. One target per course; adding again
  replaces it.
- Add `priority: any of these` for sections you don't rank (e.g. same
  schedule): it takes the first one that opens and stops there, with no upgrades.
  Leaving `priority` out means best first.
- Each check round searches the target courses first, before anyone else's.
  Right after those, if a target section is open (and not restricted) in the
  Course Finder, the bot opens the enlistment page in a separate tab, step 2,
  sets that row's section, and presses **Save & Next**. Never Final Submit.
- **After Final Submit** the enlistment page can't be changed, so the bot
  uses the **Apply Add/Drop** page instead. It notices on its own: after Final
  Submit the enlistment page loads with no enlistment rule. It checks this in
  quiet time (about 30 seconds after the bot starts, then every 6 hours), so a
  real enlist never waits on it and goes straight to the right page. Then:
  - **A course you're enlisted in** goes through *Change of Section/Schedule*:
    the bot picks the new section and the reason, presses **Proceed**, and
    answers **Yes** to its "Are you sure?" question.
  - **A course you're not enlisted in** goes through *Add/Drop → Add course*:
    the bot ticks it, picks the section and the reason, and presses **Save**.
    Never Final Submit.
  - **Only the view it needs is opened.** First two quick reads, side by
    side: your enlistment profile (which courses are yours) and the Add/Drop
    course list. Then it opens only Change of Section or only Add/Drop, and
    acts on that same view. Saved adds also open Add/Drop for a section change,
    so the clash check covers them.
  - **Drops are never sent.** Drop courses by hand.
  - After an add, the report says whether the seat looks held. If the course
    shows as enlisted, the seat is held. If it's only saved, it may be a draft
    until Final Submit, which you'd do by hand.
  - A saved add is locked on the page, so it can't move to a better section
    until it shows as enlisted.
  - The site's 5-attempt limit is not counted: the bot follows your targets.
- It starts in **dry run** mode: everything happens except sending the save.
  Switch with `/autoenlist mode live`. `/autoenlist test` does a dry run now.
  `npm run autoenlist-dry -- GERIZAL S11 S13` does one from the terminal.

If a target course isn't on the page at all (not on step 2 of the enlistment
page, or not on Add/Drop's Add course list), or the page won't let you add it
(pre-requisite, credit limit), the bot pings you once with the reason. It
keeps checking quietly at the normal pace while the section is open, and
enlists you as soon as the page allows it. You're pinged again only if the
reason changes, or after you set the target again with `/autoenlist add`. On
Add/Drop a course that is still missing costs only the quick data read (1–2
seconds); no view is opened. `/autoenlist test` always shows it.

What keeps your other classes safe:
- Before anything, the page must match what the server says you're enlisted in.
- A target that would clash with your schedule waits. Targets that only fit
  together are saved together in one save.
- The save request is checked before it leaves the browser. It must be
  `IS_FINAL_CONFIRM: 0`, and its course list must be exactly your current
  enlistment plus the planned change. Anything else is blocked.
- On Add/Drop there are two locks. Inside the page, every save is held back
  unless the bot armed it just before pressing the button (never in a dry run).
  On the network, an Add/Drop Save must be `IS_FINAL_CONFIRM: 0`, have no drop
  in it, and add exactly the planned course(s) plus adds you saved earlier. A
  Proceed must change exactly the planned course(s), from the current section to
  the planned one. Payments and anything "final" are always blocked.
- Adds and section changes never go in one request. Two targets that open
  together are done one after the other in the same run.
- Afterwards the bot reloads and compares. A full section just keeps waiting.
  A clash pop-up, an odd answer, or any unplanned change **pauses** auto-enlist
  and pings you; `/autoenlist resume` starts it again.

The code is in `src/enlist/`: `plan.js` (decisions and the request check),
`driver.js` (the enlistment page), `addDropPlan.js` and `addDropDriver.js` (the
Add/Drop page), `pickDriver.js` (which page to use), `autoEnlist.js` (one run,
start to end).

## Keeping it running
- **Keep the PC awake.** Turn sleep off; the screen can turn off.
- **Don't close the bot Chrome window** (it's off-screen, so it won't be in your way). Don't log out in it.
- **Stay signed in to Google in that window.** Then automatic re-login works.
- **If you get a 🔑 ping**, the window is back on screen. Log in there.
  Chrome Remote Desktop lets you do it from your phone. Checks resume on their
  own, and the window hides again.
- **To see the window yourself**, run `/browser show` in Discord or `npm run browser`.
  The hidden window still shows in the taskbar, but clicking it there does
  nothing, because it is parked off-screen rather than minimized.
- Chrome's debugging port listens on `127.0.0.1` only. Other programs on this PC
  could still use it, so run only software you trust.

## Files
- `src/browser.js` starts Chrome, hides and shows its window, detects logouts and re-logs in with Google.
- `src/courseFinder.js` reads sections through the Course Finder API (`GetAllDropDownList`, `GetCourseList`, `GetCFData`).
- `src/poller.js` runs the check loop and decides who to ping, per server.
- `src/sectionChanges.js` notices sections Archers Hub adds or removes.
- `src/discord.js` handles commands and decides what is public or private.
- `src/messages.js` holds the text of every message; `src/format.js` formats schedules.
- `src/store.js` saves each server's channel and everyone's watches in `data/state.json`.
- `scripts/` holds the register, browser, try and discover helpers.
