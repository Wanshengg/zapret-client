const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const {
  ZapretEngine, parseStrategy, parseStrategyLaunch, readYoutubeWs, tokenize, isProbeSuccessful,
  parseCurlMetrics, parseDpiMetrics, selectBestResult,
} = require('./engine.cjs');

async function makeRuntime(t) {
  const runtime = await fs.mkdtemp(path.join(__dirname, '.engine-test-'));
  t.after(() => fs.rm(runtime, { recursive: true, force: true }));
  await fs.mkdir(path.join(runtime, 'lists'), { recursive: true });
  await fs.writeFile(path.join(runtime, 'general.bat'), [
    '@echo off',
    'start "zapret: test" /min "%BIN%winws.exe" --wf-tcp=80,443 --hostlist="%LISTS%list-general.txt" --new',
  ].join('\r\n'));
  return runtime;
}

function fakeChild() {
  const child = new EventEmitter();
  child.exitCode = null;
  child.kill = () => {
    child.exitCode = 0;
    child.emit('exit', 0);
  };
  return child;
}

function fakeDependencies(child, probe) {
  return {
    spawn: () => child,
    exec: async () => ({ stdout: '', stderr: '' }),
    sleep: async () => {},
    probe: probe ?? (async (url) => ({
      ok: true,
      code: url.includes('youtube') ? 204 : 200,
      latency: 40,
      httpOk: 3,
      httpTotal: 3,
      ping: { ok: true, latency: 30 },
    })),
    getDpiTarget: async () => null,
    dpiProbe: async () => undefined,
  };
}

test('legacy strategies still launch winws.exe', () => {
  const source = 'start "zapret: test" /min "%BIN%winws.exe" --wf-tcp=80,443 --hostlist="%LISTS%list-general.txt" --new';
  const launch = parseStrategyLaunch(source, 'C:\\zapret');
  assert.equal(launch.executable, 'winws.exe');
  assert.deepEqual(launch.args, ['--wf-tcp=80,443', '--hostlist=C:\\zapret\\lists\\list-general.txt', '--new']);
});

test('zapret2 strategies launch winws2.exe with Lua and YouTube WS arguments', async (t) => {
  const runtime = await makeRuntime(t);
  const source = [
    'start "zapret: test" /min "%BIN%winws2.exe" --wf-tcp-out=80,443,%GameFilterTCP% --wf-udp-out=443,%GameFilterUDP% %YoutubeWSOptions% ^',
    '--lua-init=@"%LUA%blobs.lua" ^',
    '%YoutubeWSProfile% ^',
    '--name="Domain Quic" --hostlist="%LISTS%list-general.txt" --new',
  ].join('\r\n');
  const launch = parseStrategyLaunch(source, runtime, { tcp: '12', udp: '12' }, await readYoutubeWs(runtime));

  assert.equal(launch.executable, 'winws2.exe');
  assert.ok(launch.args.includes('--wf-tcp-out=80,443,12'));
  assert.ok(launch.args.includes('--wf-tcp-empty=1'));
  assert.ok(launch.args.includes('--lua-desync=wssize_first_retry'));
  assert.ok(launch.args.includes('--lua-desync=multidisorder:pos=1,midsld-1:ip_id=zero'));
  assert.ok(launch.args.some((arg) => arg.endsWith('blobs.lua')));
  assert.ok(launch.args.every((arg) => !/%[A-Za-z]/.test(arg)));
});

test('YouTube WS modes match upstream defaults and saved settings', async (t) => {
  const runtime = await makeRuntime(t);
  const utils = path.join(runtime, 'utils');
  await fs.mkdir(utils, { recursive: true });
  const settingsFile = path.join(utils, 'youtube_ws.enabled');

  assert.equal((await readYoutubeWs(runtime)).mode, 'ws-disorder');
  await fs.writeFile(settingsFile, 'mode=disabled\r\n');
  assert.deepEqual(await readYoutubeWs(runtime), { mode: 'disabled', options: '', profile: '' });
  await fs.writeFile(settingsFile, 'mode=ws-fake\r\n');
  const fake = await readYoutubeWs(runtime);
  assert.equal(fake.mode, 'ws-fake');
  assert.ok(fake.options.includes('--blob=gz:0x00000000'));
  assert.ok(fake.profile.includes('--lua-desync=fake:blob=gz:'));
  await fs.writeFile(settingsFile, 'mode=unknown\r\n');
  assert.equal((await readYoutubeWs(runtime)).mode, 'disabled');
});

test('Windows quoted arguments stay intact', () => {
  assert.deepEqual(tokenize('--hostlist="C:\\a path\\list.txt" --dpi-desync=fake --new'), [
    '--hostlist=C:\\a path\\list.txt', '--dpi-desync=fake', '--new',
  ]);
});

test('unsupported variables fail closed', () => {
  const source = 'start "zapret: test" /min "%BIN%winws.exe" --wf-tcp=%UNKNOWN%';
  assert.throws(() => parseStrategy(source, 'C:\\zapret'), /неподдерживаемую переменную/);
});

test('service probes require their expected HTTP status', () => {
  assert.equal(isProbeSuccessful(204, 204), true);
  assert.equal(isProbeSuccessful(200, 204), false);
  assert.equal(isProbeSuccessful(200, 200), true);
  assert.equal(isProbeSuccessful(403, 200), false);
  assert.equal(isProbeSuccessful(404), false);
});

test('curl and DPI metrics are parsed into milliseconds and bytes', () => {
  assert.deepEqual(parseCurlMetrics('204 0.012345 0.034567 0.056789'), {
    code: 204, connectLatency: 12, tlsLatency: 35, latency: 57,
  });
  assert.deepEqual(parseDpiMetrics('206 65536 16384 5.001'), {
    code: 206, uploadedBytes: 65536, downloadedBytes: 16384, latency: 5001,
  });
  assert.equal(parseDpiMetrics(''), null);
});

function rankedResult(id, score, dpiStatus, pingOk, avgPing) {
  return {
    strategy: id,
    strategyName: id,
    success: score === 6,
    score,
    httpTotal: 6,
    pingOk,
    pingTotal: 2,
    avgPing,
    dpi: { status: dpiStatus },
    youtube: { latency: 40 },
    discord: { latency: 50 },
  };
}

test('best strategy ranks HTTP, DPI, ping availability and latency', () => {
  const slow = rankedResult('slow.bat', 6, 'clear', 2, 80);
  const fast = rankedResult('fast.bat', 6, 'clear', 2, 25);
  const blocked = rankedResult('blocked.bat', 6, 'blocked', 2, 5);
  const lessHttp = rankedResult('less-http.bat', 5, 'clear', 2, 1);
  assert.equal(selectBestResult([slow, fast, blocked, lessHttp]).strategy, 'fast.bat');
  assert.equal(selectBestResult([blocked, slow]).strategy, 'slow.bat');
  assert.equal(selectBestResult([lessHttp, blocked]).strategy, 'blocked.bat');
  const onePing = rankedResult('one-ping.bat', 6, 'clear', 1, 1);
  assert.equal(selectBestResult([onePing, slow]).strategy, 'slow.bat');
});

test('a clean unexpected winws exit is reported', async (t) => {
  const runtime = await makeRuntime(t);
  const child = fakeChild();
  const messages = [];
  const engine = new ZapretEngine(runtime, {
    onUnexpectedExit: (message) => messages.push(message),
  }, fakeDependencies(child));

  const result = await engine.connect('general.bat');
  assert.equal(result.success, true);
  child.exitCode = 0;
  child.emit('exit', 0);
  assert.equal(engine.child, null);
  assert.deepEqual(messages, ['winws.exe самостоятельно остановился']);
});

test('disconnect during service probes cancels the pending connection', async (t) => {
  const runtime = await makeRuntime(t);
  const child = fakeChild();
  const results = [];
  const messages = [];
  let releaseProbes;
  let announceProbes;
  let probeCount = 0;
  const probeResults = new Promise((resolve) => { releaseProbes = resolve; });
  const probesStarted = new Promise((resolve) => { announceProbes = resolve; });
  const engine = new ZapretEngine(runtime, {
    onResult: async (result) => { results.push(result); },
    onUnexpectedExit: (message) => messages.push(message),
  }, fakeDependencies(child, () => {
    probeCount += 1;
    if (probeCount === 2) announceProbes();
    return probeResults;
  }));

  const connecting = engine.connect('general.bat');
  await probesStarted;
  await engine.disconnect();
  releaseProbes({ ok: true, code: 200, latency: 1 });
  assert.equal(await connecting, null);
  assert.deepEqual(results, []);
  assert.deepEqual(messages, []);
});

test('full strategy check tests every config, selects the best and cleans up', async (t) => {
  const runtime = await makeRuntime(t);
  const source = await fs.readFile(path.join(runtime, 'general.bat'), 'utf8');
  await fs.writeFile(path.join(runtime, 'general (ALT).bat'), source);
  const children = [];
  const results = [];
  const progress = [];
  const dependencies = fakeDependencies(null);
  dependencies.spawn = () => {
    const child = fakeChild();
    children.push(child);
    return child;
  };
  dependencies.getDpiTarget = async () => ({ host: 'test.example.com', provider: 'Test' });
  dependencies.dpiProbe = async () => ({ status: 'clear', okCount: 3, total: 3, blocked: 0, errors: 0, unsupported: 0, checks: [] });
  dependencies.probe = async (url) => ({
    ok: true,
    code: url.includes('youtube') ? 204 : 200,
    latency: children.length === 1 ? 90 : 35,
    httpOk: 3,
    httpTotal: 3,
    ping: { ok: true, latency: children.length === 1 ? 80 : 25 },
  });
  const engine = new ZapretEngine(runtime, {
    onResult: async (result) => { results.push(result); },
    onProgress: (value) => { progress.push(value); },
  }, dependencies);

  const summary = await engine.checkAll();
  assert.deepEqual(summary, { checked: 2, working: 2, bestStrategy: 'general (ALT).bat' });
  assert.equal(results.length, 2);
  assert.equal(children.length, 2);
  assert.ok(children.every((child) => child.exitCode === 0));
  assert.equal(engine.child, null);
  assert.equal(engine.testing, false);
  assert.ok(progress.every((item) => item.phase === 'testing'));
  assert.equal(results[0].score, 6);
  assert.equal(results[1].avgPing, 25);
  assert.ok(!(await fs.readdir(runtime)).some((name) => name.startsWith('.dpi-test-')));
});

test('full strategy check runs DPI only after YouTube and Discord probes finish', async (t) => {
  const runtime = await makeRuntime(t);
  const dependencies = fakeDependencies(fakeChild());
  let activeServiceProbes = 0;
  let finishedServiceProbes = 0;
  let dpiOverlapped = false;
  dependencies.getDpiTarget = async () => ({ host: 'test.example.com', provider: 'Test' });
  dependencies.probe = async (url) => {
    activeServiceProbes += 1;
    await Promise.resolve();
    activeServiceProbes -= 1;
    finishedServiceProbes += 1;
    return {
      ok: true,
      code: url.includes('youtube') ? 204 : 200,
      latency: 35,
      httpOk: 3,
      httpTotal: 3,
      ping: { ok: true, latency: 25 },
    };
  };
  dependencies.dpiProbe = async () => {
    dpiOverlapped = activeServiceProbes > 0;
    assert.equal(finishedServiceProbes, 2);
    return { status: 'clear', okCount: 3, total: 3, blocked: 0, errors: 0, unsupported: 0, checks: [] };
  };
  const engine = new ZapretEngine(runtime, {}, dependencies);

  const summary = await engine.checkAll();
  assert.deepEqual(summary, { checked: 1, working: 1, bestStrategy: 'general.bat' });
  assert.equal(dpiOverlapped, false);
});
