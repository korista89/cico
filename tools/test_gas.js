/* 모의 시험: 가짜 구글 시트 위에서 gas/Code.gs와 화면 쪽 저장소(src/core.js)를 실제로 연결해 돌린다.
   실행: node tools/test_gas.js   (외부 패키지 필요 없음)
   진짜 구글 배포를 대신하지는 않는다. 배포 후 확인은 README의 목록을 따른다. */
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

/* ---------- 가짜 스프레드시트: 범위 초과·칸 글자 수·잠금 규칙을 실제처럼 거절한다 ---------- */
class Range {
  constructor(sh, r, c, nr, nc) {
    if (r < 1 || c < 1 || nr < 1 || nc < 1 || r + nr - 1 > sh.maxR || c + nc - 1 > sh.maxC) throw new Error('The coordinates of the range are outside the dimensions of the sheet.');
    Object.assign(this, { sh, r, c, nr, nc });
  }
  getValues() { return Array.from({ length: this.nr }, (_, i) => Array.from({ length: this.nc }, (_, j) => (this.sh.cells[this.r - 1 + i] || [])[this.c - 1 + j] ?? '')); }
  setValues(v) {
    assert.ok(this.sh.ss.env.locked || this.sh.ss.env.inSetup, '잠금 없이 시트에 썼다');
    if (v.length !== this.nr || v.some(r => r.length !== this.nc)) throw new Error('The number of rows or columns does not match.');
    v.forEach((row, i) => row.forEach((x, j) => {
      if (typeof x === 'string' && x.length > 50000) throw new Error('Your input contains more than the maximum of 50000 characters in a single cell.');
      if (typeof x === 'string' && x[0] === '=') throw new Error('수식으로 해석될 값: ' + x);
      const R = this.r - 1 + i; (this.sh.cells[R] = this.sh.cells[R] || [])[this.c - 1 + j] = x;
    }));
    this.sh.ss.env.dirty = true; return this;
  }
  setFontWeight() { return this; } setBackground() { return this; } setNumberFormat() { return this; }
}
class Sheet {
  constructor(ss, name) { Object.assign(this, { ss, name, maxR: 1000, maxC: 26, cells: [] }); }
  getRange(a, c, nr = 1, nc = 1) { return a === 'A:Z' ? new Range(this, 1, 1, this.maxR, 26) : new Range(this, a, c, nr, nc); }
  getLastRow() { for (let i = this.cells.length; i > 0; i--) if ((this.cells[i - 1] || []).some(x => x !== '' && x != null)) return i; return 0; }
  getLastColumn() { return this.cells.reduce((m, r) => { let k = (r || []).length; while (k && (r[k - 1] === '' || r[k - 1] == null)) k--; return Math.max(m, k); }, 0); }
  getMaxRows() { return this.maxR; } getMaxColumns() { return this.maxC; }
  insertRowsAfter(_, n) { this.maxR += n; } insertColumnsAfter(_, n) { this.maxC += n; }
  deleteRow(i) { if (this.maxR <= 2) throw new Error('모든 행을 지울 수 없음'); this.cells.splice(i - 1, 1); this.maxR--; this.ss.env.dirty = true; }
  setFrozenRows() {} setColumnWidth() {}
}
function makeServer() {
  const env = { locked: false, dirty: false, inSetup: false, props: {}, lockBusy: false };
  const ss = { env, sheets: [], getId: () => 'SHEET', getUrl: () => 'https://docs.google.com/spreadsheets/d/SHEET', getSheets() { return this.sheets; }, getSheetByName(n) { return this.sheets.find(s => s.name === n) || null; }, insertSheet(n) { const s = new Sheet(this, n); this.sheets.push(s); return s; }, deleteSheet(s) { this.sheets.splice(this.sheets.indexOf(s), 1); } };
  ss.insertSheet('시트1');
  const ctx = vm.createContext({
    SpreadsheetApp: { getActiveSpreadsheet: () => ss, openById: () => ss, flush: () => { env.dirty = false; } },
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => env.props[k] ?? null, setProperty: (k, v) => { env.props[k] = v; } }) },
    LockService: { getScriptLock: () => ({ tryLock: () => { if (env.lockBusy) return false; env.locked = true; return true; }, releaseLock: () => { assert.ok(!env.dirty, 'flush 전에 잠금을 풀었다'); env.locked = false; } }) },
    HtmlService: { createHtmlOutputFromFile: f => { assert.equal(f, 'Index'); const o = { setTitle: () => o, addMetaTag: () => o }; return o; } }
  });
  vm.runInContext(read('gas/Code.gs'), ctx);
  env.inSetup = true; ctx.setup(); env.inSetup = false; env.dirty = false;
  return { ctx, ss, env };
}
/* google.script.run: 값은 JSON으로 복사되어 오가고 응답은 늦게 온다 */
function makeRun(server, net) {
  const mk = (ok, no) => new Proxy({}, { get: (_, k) => {
    if (k === 'withSuccessHandler') return f => mk(f, no);
    if (k === 'withFailureHandler') return f => mk(ok, f);
    return (...a) => { setTimeout(() => {
      if (net.down) return no(new Error('NetworkError'));
      let out; try { out = server.ctx[k](...JSON.parse(JSON.stringify(a))); out = JSON.parse(JSON.stringify(out)); } catch (e) { return no(new Error(e.message)); }
      setTimeout(() => ok(out), net.delay || 0);
    }, 0); };
  } });
  return mk();
}
function makeClient(server, disk = {}) {
  const net = { down: false, delay: 0 }, toasts = [], timers = [];
  const ctx = vm.createContext({
    console, URL, Date, Math, JSON, Map, Promise, clearTimeout: () => {}, setTimeout: f => { timers.push(f); return timers.length; },
    localStorage: { getItem: k => disk[k] ?? null, setItem: (k, v) => { disk[k] = String(v); }, removeItem: k => { delete disk[k]; } },
    google: { script: { run: makeRun(server, net) } }, document: {}, window: {}, paintSync() {}
  });
  vm.runInContext(read('src/plan.js') + '\n' + read('src/core.js') + '\nthis.Store=Store;this.DB=DB;', ctx);
  ctx.toast = m => toasts.push(m);
  return { ...ctx, ctx, net, toasts, timers, disk };
}
const idle = async c => { for (let i = 0; i < 2000; i++) { await new Promise(r => setTimeout(r, 1)); if (!c.Store.busy && (!c.Store.queue.length || c.Store.state !== 'pending')) return; } throw new Error('저장이 끝나지 않음'); };

const tests = {
  '저장한 기록을 다른 기기에서 불러온다': async () => {
    const s = makeServer(), a = makeClient(s); await a.Store.init(); await idle(a);
    assert.equal(s.ss.sheets.length, 21); assert.ok(!s.ss.getSheetByName('시트1'));
    a.Store.save('students', { name: '가온', cls: '초3-1', tier: 1 }); await idle(a);
    const b = makeClient(s); await b.Store.init();
    assert.equal(b.DB.students[0].name, '가온'); assert.equal(b.DB.settings.length, 1); assert.ok(b.DB.tasks.length > 0);
    b.Store.remove('students', b.DB.students[0].id); await idle(b);
    await a.Store.pull(); assert.equal(a.DB.students.length, 0);
  },
  '시트 기본 크기(1000행·26열)를 넘어도 저장된다': async () => {
    const s = makeServer(), a = makeClient(s); await a.Store.init(); await idle(a);
    a.Store.saveMany('praise', Array.from({ length: 1300 }, (_, i) => ({ date: '2026-03-02', cls: 'A', tokens: i }))); await idle(a);
    const wide = { }; for (let i = 0; i < 40; i++) wide['k' + i] = i; a.Store.save('t3plan', wide); await idle(a);
    const b = makeClient(s); await b.Store.init();
    assert.equal(b.DB.praise.length, 1300); assert.equal(b.DB.t3plan[0].k39, 39);
  },
  '두 사람이 같은 기록을 고치면 이전 내용이 충돌보관 탭에 남는다': async () => {
    const s = makeServer(), a = makeClient(s); await a.Store.init(); await idle(a);
    a.Store.save('meeting', { id: 'm1', problem: '처음' }); await idle(a);
    const b = makeClient(s); await b.Store.init();
    await new Promise(r => setTimeout(r, 5));
    a.Store.save('meeting', { id: 'm1', problem: 'A가 고침' }); await idle(a);
    await new Promise(r => setTimeout(r, 5));
    assert.ok(!s.ss.getSheetByName('충돌보관'), '혼자 고칠 때는 충돌이 아니다');
    b.Store.save('meeting', { id: 'm1', problem: 'B가 고침' }); await idle(b);
    const kept = s.ss.getSheetByName('충돌보관').cells; assert.equal(kept.length, 2); assert.match(kept[1][5], /A가 고침/);
    assert.ok(b.toasts.some(t => t.includes('충돌보관')));
    await a.Store.pull(); assert.equal(a.DB.meeting.length, 1); assert.equal(a.DB.meeting[0].problem, 'B가 고침');
  },
  '늦게 처음 연 사람이 이미 바뀐 설정을 되돌리지 않는다': async () => {
    const s = makeServer(), a = makeClient(s), b = makeClient(s); await Promise.all([a.Store.init(), b.Store.init()]);
    await idle(a); await idle(b);
    assert.equal(s.ss.getSheetByName('설정').getLastRow(), 2); assert.ok(!s.ss.getSheetByName('충돌보관'));
  },
  '인터넷이 끊겨도 기록이 남고, 다시 연결되면 저장된다': async () => {
    const s = makeServer(), a = makeClient(s); await a.Store.init(); await idle(a);
    a.net.down = true; a.Store.save('kudos', { id: 'k1', text: '고맙습니다' }); await idle(a);
    assert.equal(a.Store.state, 'err');
    const again = makeClient(s, a.disk); await again.Store.init(); await idle(again); // 창을 닫았다 다시 연 경우
    assert.equal(s.ss.getSheetByName('감사쪽지').getLastRow(), 2);
  },
  '동시 저장으로 잠금이 바쁘면 다시 시도한다': async () => {
    const s = makeServer(), a = makeClient(s); await a.Store.init(); await idle(a);
    s.env.lockBusy = true; a.Store.save('kudos', { id: 'k1' }); await idle(a); assert.equal(a.Store.queue.length, 1);
    s.env.lockBusy = false; a.timers.pop()(); await idle(a); assert.equal(a.Store.queue.length, 0); assert.equal(a.Store.state, 'ok');
  },
  '저장할 수 없는 기록 하나가 뒤의 기록을 막지 않는다': async () => {
    const s = makeServer(), a = makeClient(s); await a.Store.init(); await idle(a);
    a.Store.save('meeting', { id: 'big', problem: '가'.repeat(60000) }); a.Store.save('kudos', { id: 'k1' }); await idle(a);
    assert.equal(a.Store.queue.length, 0); assert.equal(s.ss.getSheetByName('감사쪽지').getLastRow(), 2); assert.equal(JSON.parse(a.disk['pbs-failed-v1']).length, 1);
  },
  '불러오는 중에 저장한 기록이 화면에서 사라지지 않는다': async () => {
    const s = makeServer(), a = makeClient(s); await a.Store.init(); await idle(a);
    a.net.delay = 30; const p = a.Store.pull(); await new Promise(r => setTimeout(r, 5));
    a.net.delay = 0; a.Store.save('kudos', { id: 'k1' }); await idle(a); await p;
    assert.equal(a.DB.kudos.length, 1);
  },
  '접속 코드가 틀리면 읽기·쓰기·삭제를 모두 거절한다': async () => {
    const s = makeServer(); s.env.props.ACCESS_CODE = '1234';
    await assert.rejects(makeClient(s).Store.init(), /ACCESS_DENIED/);
    assert.throws(() => s.ctx.apiSaveMany('', 'staff', [{ id: 'x' }], []), /ACCESS_DENIED/); assert.throws(() => s.ctx.apiRemove('9', 'staff', 'x'), /ACCESS_DENIED/);
    const ok = makeClient(s, { 'pbs-code-v1': '"1234"' }); await ok.Store.init(); assert.equal(ok.Store.mode, 'gas');
  },
  "'='로 시작하는 메모는 수식이 되지 않고, 앱에서는 원문 그대로 보인다": async () => {
    const s = makeServer(), a = makeClient(s); await a.Store.init(); await idle(a);
    a.Store.save('dpr', { id: 'd1', memo: '=IMPORTXML("x")', by: '=1' }); await idle(a); await a.Store.pull();
    assert.equal(a.DB.dpr[0].memo, '=IMPORTXML("x")'); assert.equal(a.toasts.length, 0);
  },
  'doGet이 화면을 돌려준다': async () => { assert.ok(makeServer().ctx.doGet()); }
};
(async () => {
  let bad = 0;
  for (const [n, f] of Object.entries(tests)) { try { await f(); console.log('통과  ' + n); } catch (e) { bad++; console.log('실패  ' + n + '\n      ' + (e.stack || e)); } }
  console.log(bad ? `\n${bad}건 실패` : `\n${Object.keys(tests).length}건 모두 통과`); process.exit(bad ? 1 : 0);
})();
