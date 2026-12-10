// Test harness: loads craps-game.html inline script with DOM/3D stubs and
// simulates bets + rolls to verify balance math.
const fs = require('fs');
const vm = require('vm');

const html = fs.readFileSync('Craps/craps-game.html', 'utf8');
const m = html.match(/<script>([\s\S]*?)<\/script>/);
if (!m) { console.error('no inline script found'); process.exit(1); }
let code = m[1];

// ---------- universal proxy for THREE / CANNON / canvas ctx ----------
let U;
U = new Proxy(function () {}, {
  get(t, k) {
    if (k === Symbol.toPrimitive) return () => 0;
    if (k === 'then') return undefined; // avoid thenable hangs
    return U;
  },
  set() { return true; },
  apply() { return U; },
  construct() { return U; },
});

// ---------- DOM stubs ----------
function makeEl(id = '') {
  const el = {
    id, style: {}, dataset: {}, children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener() {}, removeEventListener() {},
    appendChild(c) { this.children.push(c); return c; },
    remove() {}, setAttribute() {}, getAttribute() { return null; },
    textContent: '', innerHTML: '', value: '', disabled: false, checked: false,
    scrollTop: 0, scrollHeight: 0, clientWidth: 800, clientHeight: 600,
    parentElement: null, srcObject: null,
    getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100 }; },
    querySelector() { return makeEl(); }, querySelectorAll() { return []; },
    focus() {}, click() {}, closest() { return null; }, blur() {},
  };
  return el;
}

const els = {};
const documentStub = {
  getElementById(id) { return els[id] || (els[id] = makeEl(id)); },
  createElement(tag) {
    const el = makeEl(tag);
    if (tag === 'canvas') {
      el.width = 0; el.height = 0;
      el.getContext = () => U;
      el.toDataURL = () => 'data:,';
    }
    return el;
  },
  createElementNS() { return makeEl(); },
  querySelector() { return makeEl(); },
  querySelectorAll() { return []; },
  body: makeEl('body'),
  documentElement: makeEl('html'),
  addEventListener() {}, removeEventListener() {},
  fonts: { add() {} },
};

class AudioStub {
  constructor() { this.volume = 1; this.currentTime = 0; }
  play() { return Promise.resolve(); }
  pause() {} load() {}
}

const sandbox = {
  console,
  document: documentStub,
  THREE: U,
  CANNON: U,
  Audio: AudioStub,
  fetch: () => Promise.resolve({ ok: true, text: () => Promise.resolve('<svg></svg>') }),
  requestAnimationFrame: () => 0,
  cancelAnimationFrame: () => {},
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  alert: (msg) => console.log('[ALERT]', msg),
  setTimeout, clearTimeout, setInterval, clearInterval,
  Math, JSON, Object, Array, Number, String, Boolean, Date, Promise, Set, Map,
};
sandbox.window = sandbox;
sandbox.self = sandbox;
sandbox.top = sandbox;
sandbox.globalThis = sandbox;
sandbox.addEventListener = () => {};
sandbox.removeEventListener = () => {};
vm.createContext(sandbox);

// Append test driver inside the same scope so it can touch `let` bindings
const testCode = `
;(function runTests() {
  const results = [];
  function check(name, cond, extra) {
    results.push({ name, pass: !!cond, extra });
    console.log((cond ? 'PASS' : 'FAIL') + ' | ' + name + (extra !== undefined ? ' | ' + extra : ''));
  }

  // init like the parent game does
  let synced = null;
  initCrapsMinigame(null, 1000, (b) => { synced = b; });
  check('init balance', balance === 1000, 'balance=' + balance);

  // ---- Scenario 1: Pass Line win (natural 7 on come-out) ----
  balance = 1000; bets = {}; synced = null;
  placeBet('pass-line', 100);
  check('bet deducted', balance === 900, 'balance=' + balance);
  processRoll(3, 4); // 7 natural -> pass line wins 1:1
  // payBet returns stake+win = 200 -> balance 1100
  check('natural 7 pass win', balance === 1100, 'balance=' + balance + ' expected 1100');
  check('bets cleared after round', !bets['pass-line'], JSON.stringify(bets));

  // ---- Scenario 2: Place bet survives round end (THE BUG) ----
  balance = 1000; bets = {}; synced = null; isPointPhase = false; point = null;
  placeBet('pass-line', 100);
  placeBet('5', 100); // place bet on 5 (real bet id is '5', not 'five')
  processRoll(3, 3);    // come-out 6 -> point = 6
  check('point established', isPointPhase === true && point === 6, 'point=' + point);
  processRoll(3, 3);    // roll 6 -> point made, pass wins
  // pass pays 200; place-5 must STILL be in bets (old code wiped it -> -100)
  check('place bet survives point-made', bets['5'] === 100, 'bets=' + JSON.stringify(bets) + ' balance=' + balance);
  check('pass win credited', balance === 1000, 'balance=' + balance + ' (1000-200 bets+200 pass win)');
  // now hit the 5 -> place bet pays 100 + 100*(3/2) = 250 (standard 3:2 payout)
  processRoll(2, 3);    // total 5
  check('place bet paid later', Math.abs(balance - 1250) < 0.01, 'balance=' + balance + ' expected ~1250');
  check('place bet cleared after win', !bets['5'], JSON.stringify(bets));

  // ---- Scenario 3: Come bet resolves like pass line ----
  balance = 1000; bets = {}; synced = null; isPointPhase = false; point = null;
  placeBet('come', 100);
  placeBet('pass-line', 100);
  processRoll(2, 4);    // come-out 6 -> point
  processRoll(3, 3);    // point made -> come should pay too
  // both pass & come pay 200 each -> 1000 -200 +400 = 1200
  check('come bet paid on point made', balance === 1200, 'balance=' + balance + ' expected 1200');

  // ---- Scenario 4: Loss actually deducts ----
  balance = 1000; bets = {}; synced = null; isPointPhase = false; point = null;
  placeBet('pass-line', 100);
  processRoll(1, 1);    // come-out 2 -> craps, pass loses
  check('loss deducts', balance === 900, 'balance=' + balance);

  // ---- Scenario 5: seven-out loses pass, wins don't pass ----
  balance = 1000; bets = {}; synced = null; isPointPhase = false; point = null;
  placeBet("don't-pass-bar", 100);
  processRoll(3, 3);    // point 6
  processRoll(3, 4);    // 7 -> seven out, don't pass wins
  check('dont pass wins seven-out', balance === 1100, 'balance=' + balance);

  // ---- Scenario 6: field bet one-roll ----
  balance = 1000; bets = {}; synced = null; isPointPhase = false; point = null;
  placeBet('field', 100);
  processRoll(5, 5);    // 10 -> field wins 1:1 -> +200
  check('field win', balance === 1100, 'balance=' + balance);

  const fails = results.filter(r => !r.pass);
  console.log('\\n==== ' + (results.length - fails.length) + '/' + results.length + ' passed ====');
  if (fails.length) throw new Error('FAILURES: ' + fails.map(f => f.name).join(' | '));
})();
`;

try {
  vm.runInContext(code + testCode, sandbox, { filename: 'craps-game-inline.js' });
} catch (e) {
  console.error('HARNESS ERROR:', e.stack || e);
  process.exit(2);
}
