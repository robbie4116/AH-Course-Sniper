// Prints the live sections of one or more courses, without Discord.
//   npm run try -- GERIZAL GEETHIC
import { browserConfig } from '../src/config.js';
import { BrowserSession } from '../src/browser.js';
import { fetchSections, openSlots, probeSession, currentTermName } from '../src/courseFinder.js';
import { compactSchedule } from '../src/format.js';

const courses = process.argv.slice(2).map((c) => c.toUpperCase());
if (!courses.length) {
  console.log('Usage: npm run try -- GERIZAL [MORE CODES]');
  process.exit(1);
}

const session = new BrowserSession(browserConfig());
const login = await session.ensureLoggedIn(probeSession);
if (!login.ok) {
  console.log(`Not logged in: ${login.reason}`);
  process.exit(1);
}
const page = await session.getPage();
for (const course of courses) {
  try {
    const sections = await fetchSections(page, course);
    const open = sections.filter((s) => openSlots(s) > 0);
    console.log(`\n${course} (${currentTermName()}): ${sections.length} sections, ${open.length} with open slots`);
    for (const s of sections) {
      console.log(`  ${openSlots(s) > 0 ? 'OPEN' : 'full'}  ${s.section.padEnd(6)} ${String(s.enrolled).padStart(3)}/${s.capacity}  ${compactSchedule(s.meetings)}`);
    }
  } catch (err) {
    console.log(`\n${course}: ${err.message}`);
  }
}
process.exit(0);
