const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { findEngineExecutable, USER_FILES } = require('./updater.cjs');

test('runtime validation accepts zapret2 and legacy engines', async (t) => {
  const temporary = await fs.mkdtemp(path.join(__dirname, '.updater-test-'));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));

  for (const name of ['winws2.exe', 'winws.exe']) {
    const runtime = path.join(temporary, name);
    await fs.mkdir(path.join(runtime, 'bin'), { recursive: true });
    await fs.writeFile(path.join(runtime, 'bin', name), 'engine');
    assert.equal(await findEngineExecutable(runtime), path.join(runtime, 'bin', name));
  }

  await assert.rejects(findEngineExecutable(temporary), /winws\.exe или winws2\.exe/);
});

test('YouTube WS settings survive config updates', () => {
  assert.ok(USER_FILES.includes('utils/youtube_ws.enabled'));
  assert.ok(USER_FILES.includes('utils/game_filter.enabled'));
});
