// /api/weather - 기상청 단기·초단기·중기예보 통합 프록시
// 단기/초단기: typ02 JSON 그대로 전달
// 중기예보: typ01 raw 텍스트 파싱 → typ02 JSON 호환 형식으로 변환

// ── 기상청 호출 공통: 시간 제한 + 재시도 ─────────────────────────────
// 기상청 apihub는 가끔 {"result":{"status":500,...}}을 주거나, 연결이 끊기거나, 수십 초씩 멈춘다.
// (2026-11-30 실측: 단기예보 7~17초, 중기예보 55~65초)
const KMA_TIMEOUT_MS = 15000;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function kmaFetchJson(url, tries = 2) {
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(800);
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(KMA_TIMEOUT_MS) });
      const txt = await r.text();
      let data;
      try { data = JSON.parse(txt); }
      catch { lastErr = `HTTP ${r.status} · JSON 아님: ${txt.substring(0, 100)}`; continue; }
      const st = data?.result?.status;
      if ((st && st >= 500) || r.status >= 500) {
        lastErr = `기상청 서버 오류 ${st || r.status}: ${data?.result?.message || ''}`.trim();
        continue;
      }
      return { data };
    } catch (e) {
      lastErr = e?.name === 'TimeoutError' ? `기상청 응답 지연 (${KMA_TIMEOUT_MS / 1000}초 초과)` : e.message;
    }
  }
  return { error: lastErr };
}

// 발표시각을 3시간 앞으로 (단기예보 발표: 02·05·08·11·14·17·20·23시)
function prevShortBase(base_date, base_time) {
  const BT = [2, 5, 8, 11, 14, 17, 20, 23];
  const h = parseInt(String(base_time).substring(0, 2));
  const idx = BT.indexOf(h);
  if (idx > 0) return { base_date, base_time: String(BT[idx - 1]).padStart(2, '0') + '00' };
  const d = new Date(Date.UTC(+base_date.substring(0, 4), +base_date.substring(4, 6) - 1, +base_date.substring(6, 8)));
  d.setUTCDate(d.getUTCDate() - 1);
  const ymd = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
  return { base_date: ymd, base_time: '2300' };
}

// ── 캐시 ─────────────────────────────────────────────────────────────
// 주소에 발표시각(base_time·tmFc)이 들어가므로 같은 주소의 정상 응답은 바뀌지 않는다.
// Vercel 서울 캐시(s-maxage)와 폰 브라우저(max-age)에 저장해 두 번째부터는 기상청을 거치지 않는다.
// 실패·대체 응답은 저장하지 않거나 짧게만 저장해 금방 다시 시도한다.
const CACHE_LONG = 'public, max-age=600, s-maxage=21600, stale-while-revalidate=3600';
const CACHE_SHORT = 'public, max-age=60, s-maxage=300';
const NO_STORE = 'no-store';
const setCache = (res, v) => res.setHeader('Cache-Control', v);

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  setCache(res, NO_STORE);
  const KEY = process.env.KMA_API_KEY;
  const { type, nx, ny, base_date, base_time, regId, tmFc } = req.query;

  // 단기예보 / 초단기예보: typ02 JSON 그대로
  if (type === 'short' || type === 'ultra_short') {
    const path = type === 'short'
      ? 'VilageFcstInfoService_2.0/getVilageFcst'
      : 'VilageFcstInfoService_2.0/getUltraSrtFcst';
    // 단기예보는 3일차까지 커버해야 하므로 여유 있게 받는다 (1000이면 마지막 날이 잘릴 수 있음)
    const numRows = type === 'short' ? 1300 : 300;
    const makeUrl = (bd, bt) => `https://apihub.kma.go.kr/api/typ02/openApi/${path}`
      + `?pageNo=1&numOfRows=${numRows}&dataType=JSON`
      + `&base_date=${bd}&base_time=${bt}`
      + `&nx=${nx}&ny=${ny}&authKey=${KEY}`;

    const first = await kmaFetchJson(makeUrl(base_date, base_time));
    const ok = r => r.data?.response?.header?.resultCode === '00';
    if (ok(first)) { setCache(res, CACHE_LONG); return res.status(200).json(first.data); }

    // 단기예보: 요청한 발표가 실패하면 직전 발표(3시간 전)로 대신 준다.
    // 화면은 예보 날짜·시각 기준으로 묶으므로 이전 발표여도 그대로 표시된다.
    if (type === 'short' && /^\d{8}$/.test(String(base_date)) && /^\d{4}$/.test(String(base_time))) {
      const pb = prevShortBase(base_date, base_time);
      const second = await kmaFetchJson(makeUrl(pb.base_date, pb.base_time));
      if (ok(second)) {
        res.setHeader('X-Fallback-Base', `${pb.base_date}${pb.base_time}`);
        setCache(res, CACHE_SHORT);
        return res.status(200).json(second.data);
      }
    }

    // 기상청이 정상 형식으로 답했으면(예: 아직 발표 전) 그대로 전달 — 화면이 사유를 보여준다
    if (first.data) return res.status(200).json(first.data);
    return res.status(503).json({ error: first.error, type });
  }

  // 중기육상예보 / 중기기온예보: typ02 JSON 그대로 (권장)
  // 육상은 광역 구역코드(11B00000 등), 기온은 도시코드(11B10101 등)로 regId 체계가 다르다
  if (type === 'mid_land2' || type === 'mid_temp2') {
    const svc = type === 'mid_land2' ? 'getMidLandFcst' : 'getMidTa';
    const url = `https://apihub.kma.go.kr/api/typ02/openApi/MidFcstInfoService/${svc}`
      + `?pageNo=1&numOfRows=10&dataType=JSON&regId=${regId}&tmFc=${tmFc}&authKey=${KEY}`;
    const r = await kmaFetchJson(url);
    if (r.data) {
      if (r.data?.response?.header?.resultCode === '00') setCache(res, CACHE_LONG);
      return res.status(200).json(r.data);
    }
    return res.status(503).json({ error: r.error, type });
  }

  // 중기예보 typ01 raw → 변환 (구버전 호환용. 파싱이 불안정해 mid_land2/mid_temp2 사용 권장)
  if (type === 'mid_land' || type === 'mid_temp') {
    return await handleMidTyp01(res, KEY, type, regId, tmFc);
  }

  return res.status(400).json({ error: `Unknown type: ${type}` });
}

async function handleMidTyp01(res, KEY, type, regId, tmFc) {
  const phpFile = type === 'mid_land' ? 'fct_afs_wl.php' : 'fct_afs_wc.php';
  const tmfc10 = (tmFc || '').substring(0, 10);

  const url = `https://apihub.kma.go.kr/api/typ01/url/${phpFile}`
    + `?reg=${regId}&tmfc1=${tmfc10}&tmfc2=${tmfc10}&disp=0&help=0&authKey=${KEY}`;

  try {
    // 이전 발표 보충용이라 오래 기다리지 않는다
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    // typ01 텍스트는 EUC-KR로 내려온다. r.text()로 읽으면 하늘상태(wf) 한글이 깨진다.
    const buf = await r.arrayBuffer();
    let text;
    try {
      text = new TextDecoder('euc-kr').decode(buf);
      // 디코더가 euc-kr을 모르면 치환문자가 섞인다 → UTF-8로 되돌린다
      if (text.indexOf('\uFFFD') >= 0) text = new TextDecoder('utf-8').decode(buf);
    } catch {
      text = new TextDecoder('utf-8').decode(buf);
    }

    const trimmed = text.trim();
    if (trimmed.startsWith('{')) {
      try {
        const errJson = JSON.parse(trimmed);
        return res.status(200).json(errJson);
      } catch { /* 무시 */ }
    }

    const baseDate = (tmFc || '').substring(0, 8);
    const item = type === 'mid_land'
      ? parseMidLand(text, regId, baseDate)
      : parseMidTemp(text, regId, baseDate);

    // 파싱된 값이 있을 때만 저장 (regId만 있으면 빈 응답)
    if (Object.keys(item).length > 1) setCache(res, CACHE_LONG);
    return res.status(200).json({
      response: {
        header: { resultCode: '00', resultMsg: 'NORMAL_SERVICE' },
        body: { items: { item: [item] }, totalCount: 1, numOfRows: 1, pageNo: 1 }
      }
    });
  } catch (e) {
    return res.status(500).json({ error: e.message, type });
  }
}

function dayDiff(baseYmd, efYmd) {
  const b = new Date(+baseYmd.substring(0, 4), +baseYmd.substring(4, 6) - 1, +baseYmd.substring(6, 8));
  const e = new Date(+efYmd.substring(0, 4), +efYmd.substring(4, 6) - 1, +efYmd.substring(6, 8));
  return Math.round((e - b) / 86400000);
}

function parseMidLand(text, regId, baseDate) {
  const result = { regId };
  const lines = text.split('\n');

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('7777') || line.includes('START7777') || line.includes('END7777')) continue;

    const m = line.match(/^(\S+)\s+(\d{12})\s+(\d{12})\s+(A0[12])\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+"([^"]*)"\s+(\S+)/);
    if (!m) continue;

    const [, lineRegId, , tm_ef, mod, , , , , , wf, rn_st] = m;
    if (lineRegId !== regId) continue;
    if (mod !== 'A02') continue;

    const efDate = tm_ef.substring(0, 8);
    const efHour = parseInt(tm_ef.substring(8, 10));
    const dayOff = dayDiff(baseDate, efDate);
    if (dayOff < 3 || dayOff > 10) continue;

    const period = efHour < 12 ? 'Am' : 'Pm';
    result[`wf${dayOff}${period}`] = wf;
    const rn = parseInt(rn_st);
    result[`rnSt${dayOff}${period}`] = (isNaN(rn) || rn < 0) ? 0 : rn;
  }

  return result;
}

function parseMidTemp(text, regId, baseDate) {
  const result = { regId };
  const lines = text.split('\n');

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('7777') || line.includes('START7777') || line.includes('END7777')) continue;

    const cols = line.split(/\s+/);
    if (cols.length < 8) continue;
    if (cols[0] !== regId) continue;
    if (cols[3] !== 'A01') continue;

    const tm_ef = cols[2];
    const efDate = tm_ef.substring(0, 8);
    const dayOff = dayDiff(baseDate, efDate);
    if (dayOff < 3 || dayOff > 10) continue;

    const min = parseFloat(cols[6]);
    const max = parseFloat(cols[7]);
    if (!isNaN(min) && min > -900) result[`taMin${dayOff}`] = min;
    if (!isNaN(max) && max > -900) result[`taMax${dayOff}`] = max;
  }

  return result;
}
