// 店の計算・読み取りの芯。Apps Script・ブラウザ・Node(テスト) の3か所で同じファイルを使う。
var Calc = (function () {
// 計算の芯。DB を触らん純粋関数だけ置く（テストはここを直に叩く）。
// 時刻は店の現地時刻の文字列 "YYYY-MM-DDTHH:MM" で持つ。タイムゾーンは使わない（UTC として数えるだけ）。

const KIND_LABEL = { L: 'スタッフドリンクL', M: 'スタッフドリンクM', shot: 'ショット' };

/** "2026-12-14T21:30" → 分（エポックからの通し番号） */
function toMin(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(s || '');
  if (!m) throw new Error(`時刻の形が違う: ${s}`);
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 60000;
}
function fromMin(n) {
  const d = new Date(n * 60000);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

/** 時刻 'YYYY-MM-DDTHH:MM' の営業日。昼12時より前は前の日の営業日（16日0:30の出勤＝15日の営業日・12/16 かっちゃん） */
function businessDateOf(at) {
  const n = toMin(at.slice(0, 10) + 'T00:00') - (+at.slice(11, 13) < 12 ? 24 * 60 : 0);
  return fromMin(n).slice(0, 10);
}

// ───────── バック ─────────

/**
 * 伝票1枚のバックを出す。
 * slip = { callerIds:[id…]（呼んだ人。2人で呼んだ卓は2人）, callerId|null（昔の伝票＝1人）, drinks:[{drinkerId, kind:'L'|'M'|'shot', qty}],
 *          champagnes:[{name, sale, cost, qty, recipientId|null}] }
 * staff = Map(id → {id, name, backEligible})
 * rules = { back_L, back_M, back_shot, champagne_rate }
 * 返り値 { lines:[{recipientId, source, detail, amount}], totals:{id:amount}, problems:[文字列] }
 * problems が1つでもあれば保存させない。
 */
/** 伝票の呼んだ人（昔の伝票は callerId 1人） */
function callerIdsOf(slip) {
  if (Array.isArray(slip.callerIds)) return slip.callerIds;
  return slip.callerId != null ? [slip.callerId] : [];
}
function computeSlipBacks(slip, staff, rules) {
  const lines = [];
  const problems = [];
  const callerIds = callerIdsOf(slip);
  const callers = [];
  if (new Set(callerIds).size !== callerIds.length) problems.push('呼んだ人が重なっている');
  for (const id of callerIds) {
    const c = staff.get(id);
    if (!c) { problems.push('呼んだ人が名簿に無い'); continue; }
    if (!c.backEligible) { problems.push(`呼んだ人（${c.name}）はバック対象外の人`); continue; }
    callers.push(c);
  }
  const caller = callers.length === 1 ? callers[0] : null;

  const unit = { L: rules.back_L, M: rules.back_M, shot: rules.back_shot };
  for (const d of slip.drinks || []) {
    const drinker = staff.get(d.drinkerId);
    if (!drinker) { problems.push('飲んだ人が名簿に無い'); continue; }
    if (!(d.kind in unit)) { problems.push(`種類が違う: ${d.kind}`); continue; }
    if (!Number.isInteger(d.qty) || d.qty <= 0) { problems.push(`杯数が正の整数やない: ${d.qty}`); continue; }
    if (unit[d.kind] == null) { problems.push(`${KIND_LABEL[d.kind]}の単価が未設定`); continue; }
    // 飲んだのがバック対象外の人（月給のゆう・マサシ）は、誰が呼んだ客でもバックは付かん（12/16 かっちゃん）
    if (!drinker.backEligible) {
      lines.push({ recipientId: null, source: d.kind, detail: `${drinker.name} ${KIND_LABEL[d.kind]}×${d.qty}（バック対象外の人が飲んだ）`, amount: 0 });
      continue;
    }
    const amount = unit[d.kind] * d.qty;
    // 呼んだ人なし・呼んだ本人が飲んだ＝飲んだ本人。呼んだ人1人＝その人。2人以上で呼んだ卓で、呼んだ人以外が飲んだ分＝呼んだ人で折半（12/16 かっちゃん）
    if (!callers.length || callers.some((c) => c.id === drinker.id)) {
      lines.push({ recipientId: drinker.id, source: d.kind, detail: `${drinker.name}が飲んだ ${KIND_LABEL[d.kind]}×${d.qty}`, amount });
    } else if (caller) {
      lines.push({ recipientId: caller.id, source: d.kind, detail: `${drinker.name}が飲んだ ${KIND_LABEL[d.kind]}×${d.qty}（呼んだ人へ）`, amount });
    } else {
      const share = amount / callers.length;
      if (!Number.isInteger(share)) { problems.push(`${drinker.name}の${KIND_LABEL[d.kind]}×${d.qty}を呼んだ${callers.length}人で割ると1円未満の端数が出る`); continue; }
      for (const c of callers) lines.push({ recipientId: c.id, source: d.kind,
        detail: `${drinker.name}が飲んだ ${KIND_LABEL[d.kind]}×${d.qty}（呼んだ${callers.length}人で折半）`, amount: share });
    }
  }

  for (const c of slip.champagnes || []) {
    if (!String(c.name || '').trim()) { problems.push('シャンパンの銘柄名が空'); continue; }
    // 呼んだ人なしで、人が「誰にもつけない」を選んだ分（店の知り合いの客など・12/17 かっちゃん）。選ぶまでは従来どおり止める
    if (!callers.length && c.noBack === true) {
      if (!Number.isInteger(c.qty) || c.qty <= 0) { problems.push(`シャンパン「${c.name}」の本数が正の整数やない`); continue; }
      lines.push({ recipientId: null, source: 'champagne', detail: `${c.name}×${c.qty}本（呼んだ人なし・誰にもつけない）`, amount: 0 });
      continue;
    }
    if (!Number.isInteger(c.sale) || !Number.isInteger(c.cost) || c.sale < 0 || c.cost < 0) {
      problems.push(`シャンパン「${c.name}」の販売額・仕入額が入っていない`); continue;
    }
    if (!Number.isInteger(c.qty) || c.qty <= 0) { problems.push(`シャンパン「${c.name}」の本数が正の整数やない`); continue; }
    if (rules.champagne_rate == null) { problems.push('シャンパンのバック率が未設定'); continue; }
    // 呼んだ人が1人ならその人、2人以上なら呼んだ人で折半（12/16 かっちゃん）。おらん時は画面で人が選ぶ（機械は埋めん）
    const split = callers.length > 1;
    const recipient = caller || (split ? null : c.recipientId != null ? staff.get(c.recipientId) : null);
    if (!split && !recipient) { problems.push(`シャンパン「${c.name}」の受取人を選んでください（呼んだ人なし）`); continue; }
    if (recipient && !recipient.backEligible) { problems.push(`シャンパンの受取人（${recipient.name}）はバック対象外の人`); continue; }
    // 店の決まり（12/15 かっちゃん）：仕入れ値（税込）を500円単位で切り上げてから、売値（税抜き・値引き後）から引く。ちょうど500の倍数はそのまま
    const costCounted = Math.ceil(c.cost / 500) * 500;
    const margin = c.sale - costCounted;
    if (margin < 0) problems.push(`シャンパン「${c.name}」の仕入額が販売額より高い`);
    const per = Math.max(0, margin) * rules.champagne_rate;
    if (!Number.isInteger(per)) problems.push(`シャンパン「${c.name}」のバックに1円未満の端数が出る（${per}円）＝端数の扱いが未確定`);
    const detail = `${c.name}（販売${c.sale}−仕入${c.cost}${costCounted !== c.cost ? '→' + costCounted : ''}）×${rules.champagne_rate * 100}%×${c.qty}本`;
    const amount = Math.floor(per) * c.qty;
    if (!split) { lines.push({ recipientId: recipient.id, source: 'champagne', detail, amount }); continue; }
    const share = amount / callers.length;
    if (!Number.isInteger(share)) { problems.push(`シャンパン「${c.name}」のバックを呼んだ${callers.length}人で割ると1円未満の端数が出る`); continue; }
    for (const r of callers) lines.push({ recipientId: r.id, source: 'champagne', detail: detail + `（呼んだ${callers.length}人で折半）`, amount: share });
  }

  const totals = {};
  for (const l of lines) if (l.recipientId != null) totals[l.recipientId] = (totals[l.recipientId] || 0) + l.amount;
  return { lines, totals, problems };
}

// ───────── 勤怠 ─────────

const DAY = 24 * 60;

/** 区間の集合 [a,b) から別の集合を引く */
function subtract(intervals, cuts) {
  let out = intervals;
  for (const [c0, c1] of cuts) {
    const next = [];
    for (const [a, b] of out) {
      if (c1 <= a || c0 >= b) { next.push([a, b]); continue; }
      if (a < c0) next.push([a, c0]);
      if (c1 < b) next.push([c1, b]);
    }
    out = next;
  }
  return out;
}
function overlap([a, b], [c, d]) { return Math.max(0, Math.min(b, d) - Math.max(a, c)); }

/**
 * 1回の勤務の分数を出す。日付またぎ可（end が翌日）。
 * att = { start, end, breaks:[{start,end}] }
 * 返り値 { workMin, nightMin, overtimeMin, overtimeNightMin, problems }
 *  - 深夜＝22:00〜翌5:00
 *  - 時間外＝この勤務で実働8時間（480分）を超えた分（1回の勤務の中で、先頭から数えて480分を超えた所から）
 *  - 週40時間は別に見張る（weeklyWarnings）
 */
function computeWorkMinutes(att) {
  const problems = [];
  const s = toMin(att.start), e = toMin(att.end);
  if (e <= s) return { workMin: 0, nightMin: 0, overtimeMin: 0, overtimeNightMin: 0, problems: ['退勤が出勤より前（日付またぎなら退勤の日付を翌日に）'] };
  if (e - s > DAY) problems.push('24時間を超える勤務になっている');
  const cuts = [];
  for (const b of att.breaks || []) {
    const b0 = toMin(b.start), b1 = toMin(b.end);
    if (b1 <= b0) { problems.push('休憩の終わりが始まりより前'); continue; }
    if (b0 < s || b1 > e) problems.push('休憩が勤務時間の外にはみ出している');
    cuts.push([b0, b1]);
  }
  const work = subtract([[s, e]], cuts).sort((x, y) => x[0] - y[0]);

  // 深夜帯：勤務にかかる各日の 22:00〜翌5:00 と、前日分の 0:00〜5:00
  const firstDay = Math.floor(s / DAY) * DAY - DAY;
  const nights = [];
  for (let d = firstDay; d <= e; d += DAY) nights.push([d + 22 * 60, d + 29 * 60]);

  let workMin = 0, nightMin = 0, overtimeMin = 0, overtimeNightMin = 0;
  let acc = 0;
  for (const seg of work) {
    const len = seg[1] - seg[0];
    // 480分を超えた所で区間を割る
    const otStart = seg[0] + Math.max(0, 480 - acc);
    const ot = otStart < seg[1] ? [otStart, seg[1]] : null;
    for (const n of nights) {
      nightMin += overlap(seg, n);
      if (ot) overtimeNightMin += overlap(ot, n);
    }
    if (ot) overtimeMin += ot[1] - ot[0];
    workMin += len;
    acc += len;
  }
  return { workMin, nightMin, overtimeMin, overtimeNightMin, problems };
}

/**
 * 時給者1人の期間の時間給＝時給×働いた時間だけ。
 * 店の決まり：時給1,600円は最初から深夜の割増込みの額。深夜・時間外を別に足さん（12/15 かっちゃん）
 * shifts = [{ start, end, breaks, wage }]  wage は勤務ごとに固定した時給
 * 返り値 { workMin, base, rows }
 */
function computeHourlyPay(shifts) {
  let workMin = 0, baseX60 = 0; // 端数を最後まで持つため、円×60 の整数で数える
  const rows = [];
  for (const sh of shifts) {
    const r = computeWorkMinutes(sh);
    workMin += r.workMin;
    baseX60 += sh.wage * r.workMin;
    rows.push({ ...sh, ...r });
  }
  return { workMin, base: Math.round(baseX60 / 60), rows };
}
  return { KIND_LABEL, toMin, fromMin, businessDateOf, callerIdsOf, computeSlipBacks, computeWorkMinutes, computeHourlyPay };
})();
if (typeof module !== 'undefined') module.exports = Calc;
