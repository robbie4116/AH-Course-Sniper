import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Events, MessageFlags } from 'discord.js';
import { commands } from '../src/commands.js';
import { createBot } from '../src/discord.js';

async function run(userId, watchedCourses) {
  const { client } = createBot({ config: { ownerUserId: 'owner' }, store: { watchedCourses } });
  const replies = [];
  await client.listeners(Events.InteractionCreate)[0]({
    inGuild: () => true,
    isAutocomplete: () => false,
    isChatInputCommand: () => true,
    commandName: 'allwatches',
    user: { id: userId, username: 'Owner', displayAvatarURL: () => undefined },
    reply: async (payload) => replies.push(payload),
  });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].flags, MessageFlags.Ephemeral);
  return replies[0];
}

test('/allwatches is registered and privately displays the poller course list in an embed', async () => {
  assert.ok(commands.some((command) => command.name === 'allwatches'));
  const reply = await run('owner', () => ['LCLSONE', 'GERIZAL', 'NLP1000']);
  assert.equal(reply.embeds[0].title, 'Monitored courses');
  assert.equal(reply.embeds[0].description, '`GERIZAL`\n`LCLSONE`\n`NLP1000`');
  assert.match(reply.embeds[0].footer.text, /3 courses from watches and auto-enlist targets/);
});

test('/allwatches rejects other users before reading watches', async () => {
  let accessed = false;
  const reply = await run('other', () => { accessed = true; return []; });
  assert.equal(accessed, false);
  assert.match(JSON.stringify(reply.embeds), /owner/i);
});

test('/allwatches handles empty and oversized lists', async () => {
  assert.equal((await run('owner', () => [])).embeds[0].description, 'No watches or auto-enlist targets yet.');
  const courses = Array.from({ length: 500 }, (_, i) => `COURSE${i}`);
  const reply = await run('owner', () => courses);
  assert.equal(reply.files[0].attachment.toString().split('\n').length, 500);
});
