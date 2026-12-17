// Prints every bot message as JSON (the embed data Discord receives).
// To see them rendered, use /preview in Discord instead.
//   npm run preview            sample data
//   npm run preview -- live    real LCFILIA sections (needs the bot Chrome logged in)
import { buildPreviews, SAMPLE_SECTIONS } from '../src/previews.js';
import { currentTermName } from '../src/courseFinder.js';

let sections = SAMPLE_SECTIONS;
if (process.argv[2] === 'live') {
  const { browserConfig } = await import('../src/config.js');
  const { BrowserSession } = await import('../src/browser.js');
  const { fetchSections, probeSession } = await import('../src/courseFinder.js');
  const session = new BrowserSession({ ...browserConfig(), hideWindow: false });
  const login = await session.ensureLoggedIn(probeSession);
  if (!login.ok) throw new Error(login.reason);
  sections = await fetchSections(await session.getPage(), 'LCFILIA');
}

const previews = buildPreviews({
  sections,
  term: currentTermName() ?? 'AY 2026-2027 Term 2',
  person: { id: '111', name: 'Robbie' },
  channelId: '999',
  max: 5,
  intervalSeconds: 90,
  courseFinderUrl: 'https://archershub.dlsu.edu.ph/CourseFinder/index/53',
});
for (const { label, payload } of previews) {
  console.log(`\n===== ${label} =====`);
  console.log(JSON.stringify(payload, null, 2));
}
process.exit(0);
