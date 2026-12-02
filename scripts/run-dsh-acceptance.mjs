// Run with DSH_QA_MODULES pointing at an installed official DSH node_modules.
// All probes, profile state, and ownership records live in a disposable sandbox.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, symlink, writeFile, copyFile, cp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');
assert.ok(process.env.DSH_QA_MODULES, 'Set DSH_QA_MODULES to official DSH node_modules');
const modules = resolve(process.env.DSH_QA_MODULES);
const runtime = JSON.parse(await readFile(join(modules, '@deepseek-ai/dsh/package.json'), 'utf8'));
const sandbox = await mkdtemp(join(process.env.DSH_QA_SANDBOX_ROOT || tmpdir(), 'rollout-scout-dsh-qa-'));
const home = join(sandbox, 'dsh');
const profile = join(home, 'profiles', 'web');
const folder = join(sandbox, 'probes');
const config = { folder, prompt: 'qa-keep', provider: 'qa-local', model: 'qa-model',
  reasoningEffort: 'max', concurrency: 1, autoPauseOnMatch: true, autoDelete: true };
let server, origin, cookie, output = '';
const redact = text => text.replace(/([?&]token=)[^\s]+/g, '$1[redacted]');
async function stop() {
  const child = server;
  server = undefined;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  await exited;
  console.log(`Stopped owned DSH PID ${child.pid}`);
}
async function request(path, body, status = 200) {
  const response = await fetch(origin + path, { signal: AbortSignal.timeout(15000),
    headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
  const text = await response.text();
  assert.ok(text, `${path}: HTTP ${response.status} returned an empty body`);
  const value = JSON.parse(text);
  assert.equal(response.status, status, JSON.stringify(value));
  return value;
}
const scout = body => request('/rollout-scout', body);
async function settled(predicate) {
  const deadline = Date.now() + 20000;
  let state;
  do {
    state = await scout();
    assert.deepEqual(state.invariantErrors, []);
    if (!state.running && state.active === 0 && state.blocking === 0 && predicate(state)) return state;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error(`Scout did not settle: ${JSON.stringify(state)}`);
}
async function keepProbe(prompt = 'qa-keep') {
  await scout({ action: 'start', config: { ...config, prompt } });
  const state = await settled(state => state.protectedCount > 0);
  assert.equal(state.note, 'hit');
  assert.equal(state.launched, 1);
  const attempt = state.attempts[0];
  assert.equal(attempt.verdict, 'rollout');
  assert.equal(attempt.protected, true);
  const qa = await request('/qa/state');
  assert.equal(attempt.chars, qa.reasoning.length, 'Live reasoning must not be missed or duplicated');
  assert.equal(attempt.preview, qa.reasoning, 'Only reasoning prose belongs in the Scout preview');
  assert.equal(qa.calls.at(-1).reasoningEffort, 'max');
  assert.equal(qa.calls.at(-1).source.kind, 'dsh-plugin-rollout-scout');
  const session = qa.sessions.find(session => session.header.id === attempt.sessionId);
  assert.ok(session?.onDisk, 'Real JSONL persistence must contain the retained probe');
  assert.equal(session.live, false, 'Completed Scout agents release their live sessions');
  assert.ok(session.events.some(event => event.type === 'assistant/message'));
  if (prompt === 'qa-signed') {
    assert.ok(session.events.some(event => event.type === 'assistant/message'
      && JSON.stringify(event.data).includes('<signature>')),
    'Host persistence must retain the original signed model output');
  }
  return attempt;
}
try {
  const installed = join(profile, 'node_modules', 'dsh-plugin-rollout-scout');
  await mkdir(installed, { recursive: true });
  await mkdir(join(sandbox, 'user'), { recursive: true });
  await symlink(join(modules, '@deepseek-ai'), join(profile, 'node_modules', '@deepseek-ai'), 'junction');
  // Copy the plugin so its dynamic imports resolve the selected runtime, never
  // the previous runtime in the worktree's development node_modules.
  for (const file of ['package.json', 'cordis.patch.yml', 'plugin.client.js', '_wrap-client.mjs']) {
    await copyFile(join(root, file), join(installed, file));
  }
  await cp(join(root, 'lib'), join(installed, 'lib'), { recursive: true });
  await writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'rollout-scout-qa', private: true,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-plugin-rollout-scout'] } } }));
  await copyFile(join(root, 'test/fixtures/dsh-acceptance.mjs'), join(profile, 'fixture.mjs'));
  const fixturePatch = '- insert:\n    - id: offline-qa\n      name: ./fixture.mjs\n';
  await writeFile(join(profile, 'cordis.patch.yml'), fixturePatch);
  const phases = ['fresh', 'restart'];
  if (existsSync(join(modules, '@deepseek-ai/dsh-session-persistence-sqlite/package.json'))) phases.push('sqlite');
  let retainedId, unownedId, orphanId;
  for (const phase of phases) {
    if (phase === 'sqlite') {
      await writeFile(join(profile, 'cordis.patch.yml'), fixturePatch + `- id: session-persistence-jsonl
  disabled: true
- insert:
    - id: session-persistence-sqlite
      name: '@deepseek-ai/dsh-session-persistence-sqlite'
      config:
        root: !!js dshHomePath('sessions')
`);
    }
    output = '';
    origin = undefined;
    server = spawn(process.execPath, ['--expose-internals', join(modules, '@deepseek-ai/dsh/lib/bin.js'),
      '--profile', 'web', '--no-open', '--port', '0'], {
      env: { ...process.env, DSH_HOME: home, DSH_QA_MODULES: modules, DSH_QA_FOLDER: folder,
        USERPROFILE: join(sandbox, 'user'), HOME: join(sandbox, 'user') },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    server.stdout.on('data', chunk => { output += chunk; });
    server.stderr.on('data', chunk => { output += chunk; });
    const deadline = Date.now() + 180000;
    let entryUrl;
    for (;;) {
      entryUrl = output.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)\r?\n/)?.[1];
      if (entryUrl && output.includes('Scout QA offline adapter ready.')) break;
      if (server.exitCode !== null || Date.now() > deadline) throw new Error(`DSH ${phase} startup failed`);
      await delay(100);
    }
    origin = new URL(entryUrl).origin;
    if (existsSync(join(modules, '@deepseek-ai/dsh-host-authentication-token/package.json'))) {
      for (const path of ['/rollout-scout', '/qa/state']) {
        const anonymous = await fetch(origin + path, { redirect: 'manual' });
        assert.equal(anonymous.status, 401, `Anonymous ${path} must be refused`);
      }
      const anonymousAction = await fetch(origin + '/rollout-scout', { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'pause' }) });
      assert.equal(anonymousAction.status, 401);
    }
    const login = await fetch(entryUrl, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
    assert.equal(login.status, 303, 'DSH must accept the launch URL');
    cookie = login.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ');
    assert.ok(cookie, 'DSH must issue a session cookie');
    console.log(`Official DSH ${runtime.version}: ${phase}; PID ${server.pid}; ${origin}; sandbox ${sandbox}`);
    if (phase === 'fresh') {
      const attempt = await keepProbe();
      await scout({ action: 'rename', id: attempt.id, title: 'QA retained catch' });
      let qa = await request('/qa/state');
      assert.ok(JSON.stringify(qa.sessions.find(session => session.header.id === attempt.sessionId).events)
        .includes('QA retained catch'), 'Cold rename must persist');
      await scout({ action: 'clear' });
      await scout({ action: 'delete-all' });
      qa = await request('/qa/state');
      assert.ok(qa.sessions.some(session => session.header.id === attempt.sessionId && session.onDisk),
        'Protected probes survive both cleanup actions');
      const listed = await request('/qa/list-race', {});
      assert.ok(listed.ids.includes(attempt.sessionId));
      await scout({ action: 'unprotect', id: attempt.id });
      await scout({ action: 'clear' });
      const stale = await request('/qa/list-race');
      assert.deepEqual(stale.failures, [{ id: attempt.sessionId, name: 'SessionQueryError',
        message: `session "${attempt.sessionId}" not found` }], 'Only the explicitly deleted owned ID may disappear between list and observation');
      console.log(`PASS: deterministic stale-list reproduction; deleted owned=${attempt.sessionId}; observe=SessionQueryError not found`);
      qa = await request('/qa/state');
      assert.ok(!qa.sessions.some(session => session.header.id === attempt.sessionId), 'Explicit cleanup removes the log');
      unownedId = (await request('/qa/unowned', {})).sessionId;
      qa = await request('/qa/state');
      assert.ok(qa.sessions.some(session => session.header.id === unownedId && session.onDisk), 'Unowned same-folder fixture is persisted');
      retainedId = (await keepProbe('qa-signed')).sessionId;
      console.log(`QA ledger: retained=${retainedId}; unowned=${unownedId}`);
      console.log('PASS: plain/signed streaming, prose-only preview, raw persistence, max effort, auto-pause, cold rename, protected cleanup, explicit deletion');
      if (process.env.DSH_QA_BROWSER_MODULE) {
        const { checkBrowser } = await import(pathToFileURL(resolve(process.env.DSH_QA_BROWSER_MODULE)));
        await checkBrowser({ origin, entryUrl, sandbox, runtime: runtime.version, retainedId });
      }
      await scout({ action: 'force-stop' });
      await scout({ action: 'start', config: { ...config, prompt: 'qa-old' } });
      const deadline = Date.now() + 15000;
      let old;
      do {
        old = (await scout()).attempts.find(attempt => attempt.verdict === 'old');
        if (old) break;
        await delay(25);
      } while (Date.now() < deadline);
      assert.ok(old, 'Live negative reasoning must be classified before the model ends');
      console.log(`QA ledger: discarded=${old.sessionId}; attempt=${old.id}`);
      await scout({ action: 'pause' });
      // Agent teardown releases active/blocking before asynchronous auto-delete
      // finishes. Do not enumerate persistence across that known mutation.
      await settled(state => state.attempts.some(attempt => attempt.id === old.id && attempt.deleted));
      qa = await request('/qa/state');
      assert.deepEqual(qa.cancelled, ['qa-old'], 'Host cancellation must reach the local model AbortSignal');
      await scout({ action: 'delete-all' });
      qa = await request('/qa/state');
      assert.ok(!qa.sessions.some(session => session.header.id === old.sessionId), 'Cancelled owned probe is removed');
      assert.ok(qa.sessions.some(session => session.header.id === retainedId && session.onDisk), 'Negative cleanup preserves the retained catch');
      assert.ok(qa.sessions.some(session => session.header.id === unownedId && session.onDisk), 'Cleanup never infers ownership from folder or message source');
      console.log('PASS: live negative classification, model cancellation, owned cleanup, retained catch preservation');
      await scout({ action: 'force-stop' });
      const orphan = await keepProbe();
      await scout({ action: 'unprotect', id: orphan.id });
      orphanId = orphan.sessionId;
    } else if (phase === 'restart') {
      let qa = await request('/qa/state');
      assert.ok(qa.sessions.some(session => session.header.id === retainedId && session.onDisk));
      await scout({ action: 'start', config: { ...config, prompt: 'qa-error' } });
      const state = await settled(state => state.note === 'launch-failed');
      assert.equal(state.paused, true);
      assert.equal(state.launched, 3);
      assert.equal(state.protectedCount, 1, 'Keep survives a host restart and manifest reload');
      assert.equal(state.attempts.length, 3);
      assert.ok(state.attempts.every(attempt => attempt.status === 'error' && attempt.verdict === 'unknown' && !attempt.deleted));
      assert.match(state.lastError, /Offline QA model failure/);
      qa = await request('/qa/state');
      assert.equal(qa.calls.length, 3);
      for (const attempt of state.attempts) {
        assert.ok(qa.sessions.some(session => session.header.id === attempt.sessionId && session.onDisk),
          'Model failures must not enter automatic deletion');
      }
      assert.ok(qa.sessions.some(session => session.header.id === orphanId && session.onDisk));
      await scout({ action: 'reap' });
      assert.ok(!(await request('/qa/state')).sessions.some(session => session.header.id === orphanId));
      await scout({ action: 'delete-all' });
      qa = await request('/qa/state');
      assert.ok(qa.sessions.some(session => session.header.id === retainedId && session.onDisk),
        'Restart orphan cleanup must preserve durable Keep');
      assert.ok(qa.sessions.some(session => session.header.id === unownedId && session.onDisk),
        'Restart orphan cleanup must preserve the unowned same-folder conversation');
      for (const attempt of state.attempts) {
        assert.ok(!qa.sessions.some(session => session.header.id === attempt.sessionId));
      }
      console.log('PASS: restart retention, three-failure breaker, failed-probe preservation, orphan cleanup');

      // A failure before the first step (a pre-step hook, prompt assembly)
      // ends the turn inside DSH's turn/end publication. DSH 0.2.3-alpha.3
      // returns the claimed prompt to the inbox first, so disposing there
      // used to fail and leave every such probe live for good.
      await scout({ action: 'start', config: { ...config, prompt: 'qa-prestep-error', concurrency: 2 } });
      const preStep = await settled(state => state.note === 'launch-failed');
      assert.equal(preStep.paused, true);
      assert.ok(preStep.launched >= 3, 'The three-failure breaker trips');
      assert.equal(preStep.attempts.length, preStep.launched);
      assert.ok(preStep.attempts.every(attempt => attempt.status === 'error' && /Offline QA pre-step failure/.test(attempt.error)));
      assert.match(preStep.lastError, /Offline QA pre-step failure/);
      qa = await request('/qa/state');
      assert.equal(qa.preStepFailures.length, preStep.launched, 'A returned prompt never runs again');
      assert.ok(!qa.calls.some(call => call.prompt === 'qa-prestep-error'), 'Nothing reached the model');
      for (const attempt of preStep.attempts) {
        assert.equal(qa.sessions.find(session => session.header.id === attempt.sessionId)?.live, false,
          'Each failed probe released its live session');
      }
      await scout({ action: 'clear' });
      qa = await request('/qa/state');
      for (const attempt of preStep.attempts) {
        assert.ok(!qa.sessions.some(session => session.header.id === attempt.sessionId), 'Clear removes the failed probes');
      }
      await scout({ action: 'force-stop' });
      const after = await keepProbe();
      await scout({ action: 'unprotect', id: after.id });
      await scout({ action: 'delete-all' });
      qa = await request('/qa/state');
      assert.ok(!qa.sessions.some(session => session.header.id === after.sessionId), 'Delete all works after the failures');
      assert.ok(qa.sessions.some(session => session.header.id === retainedId && session.onDisk));
      assert.ok(qa.sessions.some(session => session.header.id === unownedId && session.onDisk));
      console.log(`PASS: pre-step failures trip the breaker and release every probe (${preStep.launched} launched); Clear, Start and Delete all still work`);
    } else {
      const refuse = async action => {
        const refused = await request('/rollout-scout', { action }, 409);
        assert.match(refused.error, /cleanup is unsupported/);
        assert.ok(refused.state.attempts.every(attempt => !attempt.deleted
          && !/unsupported|deletion/.test(attempt.error ?? '')), `${action} leaves every card ordinary`);
      };
      const card = (state, id) => state.attempts.find(attempt => attempt.id === id);
      assert.equal((await scout()).cleanupSupported, false);
      await scout({ action: 'start', config: { ...config, prompt: 'qa-error' } });
      const state = await settled(state => state.note === 'launch-failed');
      const ids = state.attempts.map(attempt => attempt.sessionId);
      assert.equal(ids.length, 3);
      const ledger = join(folder, '.rollout-scout.json');
      const before = await readFile(ledger, 'utf8');
      for (const action of ['delete-all', 'clear', 'reap']) await refuse(action);
      assert.equal(await readFile(ledger, 'utf8'), before);

      await scout({ action: 'force-stop' });
      await scout({ action: 'start', config: { ...config, prompt: 'qa-old' } });
      const deadline = Date.now() + 15000;
      let old;
      do {
        old = (await scout()).attempts.find(attempt => attempt.verdict === 'old');
        if (old) break;
        await delay(25);
      } while (Date.now() < deadline);
      assert.ok(old, 'Live negative reasoning is classified under SQLite');
      await scout({ action: 'pause' });
      const discarded = card(await settled(state => card(state, old.id)?.status === 'discarded'), old.id);
      assert.ok(!discarded.deleted && !/unsupported|deletion/.test(discarded.error ?? ''),
        'Automatic deletion is not attempted for a discarded probe');
      assert.equal(card(await scout({ action: 'protect', id: old.id }), old.id).protected, true,
        'A discarded probe stays keepable');

      await scout({ action: 'force-stop' });
      await scout({ action: 'start', config: { ...config, prompt: 'qa-keep' } });
      const caught = (await settled(state => state.attempts.some(attempt => attempt.verdict === 'rollout' && attempt.protected)))
        .attempts.find(attempt => attempt.verdict === 'rollout');
      await scout({ action: 'unprotect', id: caught.id });
      await refuse('delete-all');
      assert.equal(card(await scout({ action: 'protect', id: caught.id }), caught.id).protected, true,
        'An un-kept catch stays keepable after a refused Delete all');
      await scout({ action: 'rename', id: caught.id, title: 'QA SQLite catch' });

      const qa = await request('/qa/state');
      assert.deepEqual(qa.cancelled, ['qa-old'], 'Host cancellation still reaches the model under SQLite');
      const owned = [...ids, caught.sessionId, old.sessionId];
      for (const id of [...owned, retainedId, unownedId]) {
        const session = qa.sessions.find(session => session.header.id === id);
        assert.ok(session?.events.length, `SQLite history remains readable for ${id}`);
        assert.equal(session.onDisk, undefined, 'The active provider has no JSONL locator');
        if (owned.includes(id)) assert.equal(session.attached, true);
      }
      assert.ok(JSON.stringify(qa.sessions.find(session => session.header.id === caught.sessionId).events)
        .includes('QA SQLite catch'), 'Rename persists under SQLite');
      const ledgerAfter = JSON.parse(await readFile(ledger, 'utf8'));
      assert.ok(owned.every(id => ledgerAfter.owned.includes(id)) && ledgerAfter.deleting.length === 0);
      console.log('PASS: SQLite cleanup refusal keeps catches and discarded probes keepable, skips auto-delete, preserves ownership, membership and histories');
      if (process.env.DSH_QA_BROWSER_MODULE) {
        const { checkUnsupportedCleanup } = await import(pathToFileURL(resolve(process.env.DSH_QA_BROWSER_MODULE)));
        await checkUnsupportedCleanup({ entryUrl, sandbox, runtime: runtime.version, title: 'QA SQLite catch' });
      }
    }
    if (process.env.DSH_QA_LOG_DIR) {
      await writeFile(join(process.env.DSH_QA_LOG_DIR, `host-${runtime.version}-${phase}.log`), redact(output));
    }
    await stop();
  }
} catch (error) {
  console.error(redact(output));
  throw error;
} finally {
  await stop();
  await rm(sandbox, { recursive: true, force: true });
  console.log(`Removed owned sandbox ${sandbox}`);
}
