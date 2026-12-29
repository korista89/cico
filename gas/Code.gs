/**
 * 경은 SW-PBS 운영실 — Google Apps Script 서버
 * 구글 시트 하나에 기록을 탭별로 저장합니다.
 *  - A열 id · B열 updatedAt · C열 by · D열 json(앱이 읽는 원본) · E열부터 사람이 읽는 사본
 *  - 스크립트 속성 ACCESS_CODE를 설정하면 접속 코드를 확인합니다 (선택).
 */
var APP_TITLE = '경은 SW-PBS 운영실';
var COLS = ['settings', 'staff', 'students', 'bir', 'dpr', 't3log', 't3plan', 'consult', 'praise', 'obs', 'teach', 'market', 'meeting', 'tasks', 'fidelity', 'etlp', 'coaching', 'requests', 'kudos', 'budget', 'weekly'];
var SHEET_NAMES = {
  settings: '설정', staff: '교직원', students: '학생', bir: '행동사건_BIR', dpr: 'CICO_DPR', t3log: 'Tier3_일일기록', t3plan: 'Tier3_FBA_BIP',
  consult: 'Tier3_상담', praise: '칭찬토큰', obs: '4대1_관찰', teach: '직접교수', market: '토큰마켓', meeting: '월례회의', tasks: '로드맵',
  fidelity: 'TFI', etlp: 'ETLP', coaching: 'GROW_코칭', requests: '지원요청', kudos: '감사쪽지', budget: '예산집행', weekly: 'CICO_주간분석'
};
var BASE_HEAD = ['id', 'updatedAt', 'by', 'json'];
var CONFLICT_SHEET = '충돌보관';
var CONFLICT_HEAD = ['보관시각', '구분', 'id', '이전저장시각', '이전입력자', '이전json'];
var MAX_CELL = 49000;  // 구글 시트 한 칸 한도 50,000자보다 조금 작게
var MAX_VIEW = 5000;   // 사람이 읽는 사본 칸의 최대 글자 수

function doGet() {
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle(APP_TITLE)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, viewport-fit=cover');
  // X-Frame-Options는 기본값을 쓴다. 학생 자료 화면을 다른 사이트가 몰래 끼워 넣지 못하게 하기 위함이다.
}

/** 편집기에서 한 번 실행: 시트 탭 생성 + 권한 승인 */
function setup() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('구글 시트의 [확장 프로그램 → Apps Script]에서 열어 실행하세요.');
  PropertiesService.getScriptProperties().setProperty('SHEET_ID', ss.getId());
  COLS.forEach(function (c) { sheet_(c); });
  var first = ss.getSheetByName('Sheet1') || ss.getSheetByName('시트1');
  if (first && ss.getSheets().length > 1 && first.getLastRow() === 0) ss.deleteSheet(first);
  return '준비 완료: ' + ss.getUrl();
}

function ss_() {
  var id = PropertiesService.getScriptProperties().getProperty('SHEET_ID');
  var ss = id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('NOT_READY');
  return ss;
}
function sheet_(col) {
  if (COLS.indexOf(col) < 0) throw new Error('UNKNOWN_COLLECTION');
  var ss = ss_(), name = SHEET_NAMES[col] || col;
  var sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, BASE_HEAD.length).setValues([BASE_HEAD]).setFontWeight('bold').setBackground('#e3ecf8');
    sh.setFrozenRows(1);
    sh.getRange('A:Z').setNumberFormat('@');
    sh.setColumnWidth(4, 60);
  }
  return sh;
}
function check_(code) {
  var need = PropertiesService.getScriptProperties().getProperty('ACCESS_CODE');
  if (need && String(code || '') !== String(need)) throw new Error('ACCESS_DENIED');
}

function apiLoadAll(code) {
  check_(code);
  var ss = ss_(), data = {}, skipped = 0;
  COLS.forEach(function (c) {
    var sh = ss.getSheetByName(SHEET_NAMES[c] || c);
    data[c] = [];
    if (!sh || sh.getLastRow() < 2) return;
    var vals = sh.getRange(2, 4, sh.getLastRow() - 1, 1).getValues();
    for (var i = 0; i < vals.length; i++) {
      var s = vals[i][0];
      if (!s) continue;
      try { data[c].push(JSON.parse(s)); } catch (e) { skipped++; /* 손상된 행은 건너뛰고 개수를 알림 */ }
    }
  });
  return { data: data, sheetUrl: ss.getUrl(), skipped: skipped };
}

/** 사람이 읽는 사본 칸. '='로 시작하는 메모가 수식으로 실행되지 않게 막는다. */
function cell_(x) {
  if (x === undefined || x === null) return '';
  var s = String(x);
  if (s.length > MAX_VIEW) s = s.slice(0, MAX_VIEW) + '…';
  return s.charAt(0) === '=' ? "'" + s : s;
}
/** 새 시트는 1000행 × 26열이다. 범위를 벗어나면 저장이 실패하므로 먼저 늘린다. */
function ensureSize_(sh, rows, cols) {
  var r = sh.getMaxRows(), c = sh.getMaxColumns();
  if (rows > r) sh.insertRowsAfter(r, Math.max(rows - r, 500));
  if (cols > c) sh.insertColumnsAfter(c, cols - c);
}
/** 저장 잠금. 잠금을 풀기 전에 flush()로 시트에 확정한다 (Lock.releaseLock 공식 문서 권고). */
function withLock_(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw new Error('BUSY');
  try {
    var out = fn();
    SpreadsheetApp.flush();
    return out;
  } finally {
    lock.releaseLock();
  }
}
/** 두 사람이 같은 기록을 고쳤을 때, 덮어쓰이는 이전 내용을 별도 탭에 남긴다. */
function keepConflicts_(rows) {
  if (!rows.length) return;
  var ss = ss_(), sh = ss.getSheetByName(CONFLICT_SHEET);
  if (!sh) {
    sh = ss.insertSheet(CONFLICT_SHEET);
    sh.getRange(1, 1, 1, CONFLICT_HEAD.length).setValues([CONFLICT_HEAD]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  var start = sh.getLastRow() + 1;
  ensureSize_(sh, start + rows.length - 1, CONFLICT_HEAD.length);
  sh.getRange(start, 1, rows.length, CONFLICT_HEAD.length).setNumberFormat('@').setValues(rows);
}

/**
 * 기록 저장 (같은 id는 덮어쓰기, 없으면 추가).
 * opt.base[i]  : 화면이 알고 있던 이전 updatedAt. 시트 값과 다르면 그 사이 다른 사람이 고친 것이다.
 * opt.onlyNew  : 이미 있는 id는 건드리지 않는다 (첫 실행 기본 자료용).
 * BAD_REQUEST · TOO_LARGE 오류는 다시 보내도 성공하지 않는다. 나머지 오류는 앱이 재시도한다.
 */
function apiSaveMany(code, col, recs, views, opt) {
  check_(code);
  if (COLS.indexOf(col) < 0 || !Array.isArray(recs)) throw new Error('BAD_REQUEST');
  opt = opt || {};
  var base = opt.base || [];
  var jsons = recs.map(function (rec) {
    if (!rec || !rec.id) throw new Error('BAD_REQUEST');
    var s = JSON.stringify(rec);
    if (s.length > MAX_CELL) throw new Error('TOO_LARGE');
    return s;
  });
  if (!recs.length) return { ok: true, n: 0, conflicts: 0 };
  return withLock_(function () {
    var sh = sheet_(col);
    var head = sh.getRange(1, 1, 1, Math.max(sh.getLastColumn(), BASE_HEAD.length)).getValues()[0].map(String);
    var headLen = head.length;
    (views || []).forEach(function (v) {
      Object.keys(v || {}).forEach(function (k) { if (head.indexOf(k) < 0) head.push(k); });
    });
    ensureSize_(sh, 1, head.length);
    if (head.length > headLen) sh.getRange(1, 1, 1, head.length).setNumberFormat('@').setValues([head.map(cell_)]).setFontWeight('bold');

    var last = sh.getLastRow(), rowOf = {};
    if (last >= 2) {
      sh.getRange(2, 1, last - 1, 2).getValues().forEach(function (r, i) {
        rowOf['#' + r[0]] = { at: i + 2, updatedAt: String(r[1]) };
      });
    }
    var updates = [], appended = [], conflicts = [];
    recs.forEach(function (rec, i) {
      var v = (views && views[i]) || {}, key = '#' + rec.id, cur = rowOf[key];
      if (cur && opt.onlyNew) return;
      var updatedAt = String(rec.updatedAt || new Date().toISOString());
      var row = head.map(function (h) {
        if (h === 'id') return String(rec.id);
        if (h === 'updatedAt') return updatedAt;
        if (h === 'by') return cell_(rec.by);
        if (h === 'json') return jsons[i];
        return cell_(v[h]);
      });
      if (!cur) {
        rowOf[key] = { slot: appended.length, updatedAt: updatedAt };
        appended.push(row);
      } else if (cur.at) {
        if (cur.updatedAt !== updatedAt && cur.updatedAt !== String(base[i] || '')) {
          var old = sh.getRange(cur.at, 1, 1, BASE_HEAD.length).getValues()[0];
          conflicts.push([new Date().toISOString(), SHEET_NAMES[col], String(old[0]), String(old[1]), cell_(old[2]), String(old[3])]);
        }
        updates.push({ at: cur.at, row: row });
      } else {
        appended[cur.slot] = row; // 한 번에 같은 id가 두 번 온 경우 뒤의 것이 최종
      }
    });
    keepConflicts_(conflicts); // 덮어쓰기 전에 먼저 보관
    updates.forEach(function (u) {
      sh.getRange(u.at, 1, 1, u.row.length).setNumberFormat('@').setValues([u.row]);
    });
    if (appended.length) {
      ensureSize_(sh, last + appended.length, head.length);
      sh.getRange(last + 1, 1, appended.length, head.length).setNumberFormat('@').setValues(appended);
    }
    return { ok: true, n: recs.length, conflicts: conflicts.length };
  });
}

function apiRemove(code, col, id) {
  check_(code);
  if (COLS.indexOf(col) < 0 || !id) throw new Error('BAD_REQUEST');
  return withLock_(function () {
    var sh = sheet_(col), last = sh.getLastRow();
    if (last < 2) return { ok: true };
    var ids = sh.getRange(2, 1, last - 1, 1).getValues();
    for (var i = ids.length - 1; i >= 0; i--) {
      if (String(ids[i][0]) !== String(id)) continue;
      // 고정된 머리글만 남기고 모든 행을 지울 수는 없으므로 빈 행을 하나 둔다
      if (sh.getMaxRows() <= 2) sh.insertRowsAfter(sh.getMaxRows(), 1);
      sh.deleteRow(i + 2);
    }
    return { ok: true };
  });
}
