#!/usr/bin/env node
/*
 * Callback-binding gate.
 *
 * Drives login() and handleCallback() of the built UMD bundles (plain and
 * minified) in a stubbed browser tab (window.location / history /
 * sessionStorage / crypto, fetch) and asserts that a callback is exchanged only
 * for the sign-in this tab started, always with that sign-in's PKCE
 * code_verifier.
 *
 * No test framework (keeps the zero-dependency posture) — plain Node + assert.
 * Run after a build:  npm test
 */
'use strict';

const assert = require('assert');
const path = require('path');
const { webcrypto, createHash } = require('crypto');

const DIST = path.join(__dirname, '..', 'dist');
const BUILDS = ['service-login.js', 'service-login.min.js'];
const REDIRECT_URI = 'https://app.example/callback';

// The build under test; every case runs once per entry of BUILDS.
let WeeglooServiceLogin = null;

function memoryStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
  };
}

// One browser tab: its address bar, its sessionStorage and the requests it sent.
function openTab({ secure = true } = {}) {
  const tab = { assigned: null, search: '', requests: [] };
  global.window = {
    crypto: secure ? webcrypto : { getRandomValues: (bytes) => webcrypto.getRandomValues(bytes) },
    sessionStorage: memoryStorage(),
    location: {
      pathname: '/callback',
      hash: '',
      get search() { return tab.search; },
      assign(url) { tab.assigned = url; },
    },
    history: {
      replaceState(_state, _title, url) { tab.search = new URL(url, REDIRECT_URI).search; },
    },
  };
  global.fetch = async (url, init) => {
    tab.requests.push({ url, body: JSON.parse(init.body) });
    const tokens = { accessToken: 'AT', expiresAt: new Date(Date.now() + 3600e3).toISOString() };
    return new Response(JSON.stringify(tokens), { status: 200, headers: { 'content-type': 'application/vnd.com.weegloo.v1+json' } });
  };
  return tab;
}

// A client bound to the tab opened last (init() caches per spaceId, so each case uses its own).
let spaceSeq = 0;
function clientOf() {
  return WeeglooServiceLogin.init({ spaceId: 'space' + (++spaceSeq) });
}

function loginQueryOf(tab) {
  return new URL(tab.assigned).searchParams;
}

function s256(verifier) {
  return createHash('sha256').update(verifier).digest('base64url');
}

const cases = [];
function test(name, fn) { cases.push({ name, fn }); }


test('login() without redirectUri sends an S256 code_challenge and no state', async () => {
  const tab = openTab();
  await clientOf().login();

  const query = loginQueryOf(tab);
  assert.ok(query.get('code_challenge'));
  assert.strictEqual(query.get('code_challenge_method'), 'S256');
  assert.strictEqual(query.has('state'), false);
  assert.strictEqual(query.has('redirect_uri'), false);
});


test('the callback of that login is exchanged with its code_verifier', async () => {
  const tab = openTab();
  const auth = clientOf();
  await auth.login();
  tab.search = '?exchangeToken=ET-mine';

  await auth.handleCallback();

  assert.strictEqual(tab.requests.length, 1);
  assert.strictEqual(tab.requests[0].body.exchangeToken, 'ET-mine');
  assert.strictEqual(s256(tab.requests[0].body.codeVerifier), loginQueryOf(tab).get('code_challenge'));
  assert.strictEqual(tab.search, '');
  assert.ok(auth.isLoggedIn());
});


test('a callback this tab did not start is refused without calling the server', async () => {
  const tab = openTab();
  const auth = clientOf();
  tab.search = '?exchangeToken=ET-attacker';

  await assert.rejects(auth.handleCallback(), { code: 'STATE_MISMATCH' });

  assert.strictEqual(tab.requests.length, 0);
  assert.strictEqual(tab.search, '');
  assert.strictEqual(auth.isLoggedIn(), false);
});


test('a second callback for one login is refused', async () => {
  const tab = openTab();
  const auth = clientOf();
  await auth.login();
  tab.search = '?exchangeToken=ET-mine';
  await auth.handleCallback();
  tab.search = '?exchangeToken=ET-attacker';

  await assert.rejects(auth.handleCallback(), { code: 'STATE_MISMATCH' });

  assert.strictEqual(tab.requests.length, 1);
});


test('handleCallback() on a page that is not a callback rejects as earlier versions did, not with STATE_MISMATCH', async () => {
  const tab = openTab();
  const auth = clientOf();
  tab.search = '?page=2';

  await assert.rejects(auth.handleCallback(), (e) => e.code === undefined && /"exchangeToken" not found/.test(e.message));

  assert.strictEqual(tab.requests.length, 0);
  assert.strictEqual(tab.search, '?page=2');
});


test('login({ redirectUri }) sends redirect_uri, an S256 code_challenge and a state', async () => {
  const tab = openTab();
  await clientOf().login({ redirectUri: REDIRECT_URI });

  const query = loginQueryOf(tab);
  assert.strictEqual(query.get('redirect_uri'), REDIRECT_URI);
  assert.ok(query.get('code_challenge'));
  assert.strictEqual(query.get('code_challenge_method'), 'S256');
  assert.ok(query.get('state'));
});


test('a redirectUri callback with another state is refused without calling the server', async () => {
  const tab = openTab();
  const auth = clientOf();
  await auth.login({ redirectUri: REDIRECT_URI });
  tab.search = '?exchangeToken=ET-attacker&state=foreign';

  await assert.rejects(auth.handleCallback(), { code: 'STATE_MISMATCH' });

  assert.strictEqual(tab.requests.length, 0);
});


test('a redirectUri callback with its state is exchanged with its code_verifier', async () => {
  const tab = openTab();
  const auth = clientOf();
  await auth.login({ redirectUri: REDIRECT_URI });
  const query = loginQueryOf(tab);
  tab.search = '?exchangeToken=ET-mine&state=' + query.get('state');

  await auth.handleCallback();

  assert.strictEqual(s256(tab.requests[0].body.codeVerifier), query.get('code_challenge'));
  assert.strictEqual(tab.search, '');
});


test('a redirectUri callback carrying an error rejects with LOGIN_FAILED', async () => {
  const tab = openTab();
  const auth = clientOf();
  await auth.login({ redirectUri: REDIRECT_URI });
  tab.search = '?error=approval_required&contact=owner%40example.com&state=' + loginQueryOf(tab).get('state');

  await assert.rejects(auth.handleCallback(), { code: 'LOGIN_FAILED', error: 'approval_required', contact: 'owner@example.com' });

  assert.strictEqual(tab.requests.length, 0);
});


test('login() outside a secure context rejects with PKCE_UNSUPPORTED and stays on the page', async () => {
  const tab = openTab({ secure: false });
  const auth = clientOf();

  await assert.rejects(auth.login(), { code: 'PKCE_UNSUPPORTED' });
  await assert.rejects(auth.login({ redirectUri: REDIRECT_URI }), { code: 'PKCE_UNSUPPORTED' });

  assert.strictEqual(tab.assigned, null);
});


(async () => {
  const failures = [];
  for (const build of BUILDS) {
    WeeglooServiceLogin = require(path.join(DIST, build));
    for (const { name, fn } of cases) {
      try {
        await fn();
      } catch (e) {
        failures.push(build + ': ' + name + '\n    ' + (e && e.message));
      }
    }
  }
  if (failures.length) {
    console.error('callback test FAILED:\n  - ' + failures.join('\n  - '));
    process.exit(1);
  }
  console.log('callback test OK (' + cases.length + ' cases x ' + BUILDS.length + ' builds)');
})();
