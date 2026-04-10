const express = require('express');
const axios   = require('axios');
const path    = require('path');

const app  = express();
const PORT = process.env.PORT || 3000;

// ─── EDIT THIS LIST ───────────────────────────────────────────────────────────
const DRAFTERS = ['Teeks', 'Yosh', 'Tono', 'Meesh', 'Muhx', 'Yamonz'];
// ─────────────────────────────────────────────────────────────────────────────

const ODDS_API_KEY = process.env.ODDS_API_KEY;
const ESPN_URL = 'https://site.api.espn.com/apis/site/v2/sports/golf/pga/scoreboard';

let oddsCache = { data: null, t: 0 };
let lbCache   = { data: null, t: 0 };
const TTL = 60_000;

// ── Fantasy scoring constants ─────────────────────────────────────────────────
const F = {
  eagle: 5, birdie: 2, par: 0, bogey: -1, dbl: -2,
  lowSolo: 4, lowTied: 2, lowTourn: 5,
  // Round leader tiers (applied after R1, R2, R3 — non-compounding)
  rLead1: 5, rLead2: 3, rLead5: 2, rLead10: 1,
  streakMult: 1.5, streakMin: 2,
};

// Finish bonuses × 0.7, rounded up
function finishBonus(pos) {
  if (!pos || pos < 1) return 0;
  const raw = pos === 1 ? 20 : pos === 2 ? 15 : pos === 3 ? 10
            : pos === 4 ? 8  : pos === 5 ? 7  : pos <= 10 ? 5
            : pos <= 15 ? 2  : pos <= 25 ? 1  : 0;
  return Math.ceil(raw * 0.7);
}

function parseRel(s) {
  if (!s || s === '-') return null;
  if (s === 'E') return 0;
  const n = parseInt(s);
  return isNaN(n) ? null : n;
}

function relPts(rel) {
  if (rel <= -2) return F.eagle;
  if (rel === -1) return F.birdie;
  if (rel === 0)  return F.par;
  if (rel === 1)  return F.bogey;
  return F.dbl;
}

// Apply compounding consecutive-under-par streak multiplier.
// 1st under-par hole in a streak: normal pts
// 2nd: pts × 1.3
// 3rd: pts × 1.3²
// 4th: pts × 1.3³  ...etc.
function calcHolePts(holes) {
  let total = 0;
  let streakLen = 0; // how many consecutive under-par holes so far

  for (const h of holes) {
    if (h.rel === null || h.rel === undefined) continue;
    const pts = relPts(h.rel);
    if (h.rel < 0) {
      // multiplier = 1.3^streakLen (0 → ×1, 1 → ×1.3, 2 → ×1.69, ...)
      const mult = Math.pow(F.streakMult, streakLen);
      total += +(pts * mult).toFixed(2);
      streakLen++;
    } else {
      total += pts;
      streakLen = 0;
    }
  }
  return +total.toFixed(2);
}

function parseDisp(s) {
  if (!s || s === '–' || s === '-') return null;
  if (s === 'E') return 0;
  const n = parseInt(s);
  return isNaN(n) ? null : n;
}

function calcFantasy(players) {
  const sc = {};
  players.forEach(p => { sc[p.id] = { total: 0, holes: 0, low: 0, lowTourn: 0, leader: 0, finish: 0, projFinish: 0 }; });

  // Per-round: hole pts + streak, then lowest round bonus
  for (let rn = 1; rn <= 4; rn++) {
    const entries = players
      .map(p => ({ p, r: p.rounds.find(r => r.n === rn) }))
      .filter(e => e.r?.holes.length > 0);

    // Hole fantasy points
    entries.forEach(({ p, r }) => {
      const pts = calcHolePts(r.holes);
      sc[p.id].holes = +(sc[p.id].holes + pts).toFixed(2);
      sc[p.id].total = +(sc[p.id].total + pts).toFixed(2);
    });

    // Lowest round bonus (complete rounds with known strokes)
    const complete = entries.filter(e => e.r.done && e.r.strokes);
    if (complete.length) {
      const min = Math.min(...complete.map(e => e.r.strokes));
      const lows = complete.filter(e => e.r.strokes === min);
      const bonus = lows.length === 1 ? F.lowSolo : F.lowTied;
      lows.forEach(({ p }) => {
        sc[p.id].low   += bonus;
        sc[p.id].total += bonus;
      });
    }
  }

  // Low round of tournament bonus (+5) — lowest single completed round across all rounds
  const allCompleteRounds = [];
  players.forEach(p => {
    for (let n = 1; n <= 4; n++) {
      const r = p.rounds.find(r => r.n === n);
      if (r?.done && r.strokes > 0) allCompleteRounds.push({ id: p.id, strokes: r.strokes });
    }
  });
  if (allCompleteRounds.length) {
    const minStrokes = Math.min(...allCompleteRounds.map(r => r.strokes));
    const lowTournIds = [...new Set(allCompleteRounds.filter(r => r.strokes === minStrokes).map(r => r.id))];
    lowTournIds.forEach(id => {
      sc[id].lowTourn += F.lowTourn;
      sc[id].total     = +(sc[id].total + F.lowTourn).toFixed(2);
    });
  }

  // Leader bonuses after R1, R2, R3 — tiered, non-compounding
  // 1st: +5, 2nd: +3, T3-5: +2, T6-10: +1
  [1, 2, 3].forEach(thru => {
    const eligible = players.filter(p =>
      Array.from({ length: thru }, (_, i) => i + 1)
           .every(rn => p.rounds.find(r => r.n === rn)?.done)
    );
    if (!eligible.length) return;

    const cumScores = eligible.map(p => {
      const cum = Array.from({ length: thru }, (_, i) => i + 1).reduce((acc, rn) => {
        const v = parseDisp(p.rounds.find(r => r.n === rn)?.disp);
        return v !== null ? acc + v : acc;
      }, 0);
      return { p, cum };
    }).sort((a, b) => a.cum - b.cum);

    // Assign position (ties share the position)
    let pos = 1;
    cumScores.forEach((entry, i) => {
      if (i > 0 && entry.cum !== cumScores[i - 1].cum) pos = i + 1;
      const bonus = pos === 1 ? F.rLead1 : pos === 2 ? F.rLead2 : pos <= 5 ? F.rLead5 : pos <= 10 ? F.rLead10 : 0;
      if (bonus) {
        sc[entry.p.id].leader += bonus;
        sc[entry.p.id].total  = +(sc[entry.p.id].total + bonus).toFixed(2);
      }
    });
  });

  // Finish bonuses — only applied when tournament is final (leader finished R4)
  const leader = players.find(p => p.pos === 1);
  const tournDone = !!(leader?.rounds.find(r => r.n === 4)?.done);

  players.forEach(p => {
    const proj = finishBonus(p.pos);
    sc[p.id].projFinish = proj;
    if (tournDone && proj) {
      sc[p.id].finish = proj;
      sc[p.id].total  = +(sc[p.id].total + proj).toFixed(2);
    }
  });

  return { sc, tournDone };
}

// ── Express ───────────────────────────────────────────────────────────────────
app.use(express.json());
app.use(express.static(path.join(__dirname)));

app.get('/api/drafters', (_, res) => res.json({ drafters: DRAFTERS }));

app.get('/api/odds', async (req, res) => {
  if (oddsCache.data && Date.now() - oddsCache.t < TTL) return res.json(oddsCache.data);
  if (!ODDS_API_KEY) return res.status(500).json({ error: 'ODDS_API_KEY not set' });

  const sports = [
    'golf_masters_tournament_winner', 'golf_pga_championship_winner',
    'golf_us_open_winner',            'golf_the_open_championship_winner',
  ];

  let players = [], sport = null;
  for (const s of sports) {
    try {
      const r = await axios.get(`https://api.the-odds-api.com/v4/sports/${s}/odds`, {
        params: { apiKey: ODDS_API_KEY, regions: 'us', markets: 'outrights', oddsFormat: 'american' },
        timeout: 8000,
      });
      if (r.data?.length) {
        sport = s;
        const market = r.data[0].bookmakers?.[0]?.markets?.find(m => m.key === 'outrights');
        if (market) {
          players = market.outcomes
            .map(o => ({ name: o.name, odds: o.price > 0 ? `+${o.price}` : `${o.price}`, oddsValue: o.price }))
            .sort((a, b) => a.oddsValue - b.oddsValue);
        }
        break;
      }
    } catch {}
  }
  const result = { players, sport };
  oddsCache = { data: result, t: Date.now() };
  res.json(result);
});

app.get('/api/leaderboard', async (req, res) => {
  if (lbCache.data && Date.now() - lbCache.t < TTL) return res.json(lbCache.data);

  try {
    const resp = await axios.get(ESPN_URL, { timeout: 10000 });
    const event = resp.data.events?.[0];
    if (!event) return res.json({ players: [], tournament: null });

    const comp        = event.competitions?.[0];
    const competitors = comp?.competitors || [];
    const statusText  = comp?.status?.type?.shortDetail || '';
    const eventId     = event.id;

    // Extract tee times directly from scoreboard status — no secondary API calls needed.
    // ESPN embeds the tee time in c.status.type.shortDetail (e.g. "9:00 AM ET") for
    // players who haven't started yet, and "Thru N" / "F" for players in progress.
    const teeTimeMap = {};
    for (const c of competitors) {
      const detail = c.status?.type?.shortDetail || '';
      // Matches patterns like "9:00 AM ET", "10:12 AM ET", "8:48 AM"
      if (/^\d{1,2}:\d{2}\s*(AM|PM)/i.test(detail)) {
        teeTimeMap[c.id] = detail;
      } else if (c.status?.teeTime) {
        // fallback: ISO teeTime field if present
        teeTimeMap[c.id] = c.status.teeTime;
      }
    }

    const players = competitors.map((c, idx) => {
      const athlete = c.athlete || {};
      const rounds  = [];

      for (let n = 1; n <= 4; n++) {
        const rls = (c.linescores || []).find(l => l.period === n);
        if (!rls) continue;

        const holes = (rls.linescores || []).map(h => ({
          hole:    h.period,
          strokes: Math.round(h.value),
          display: h.displayValue,
          rel:     parseRel(h.scoreType?.displayValue),
        }));

        const strokes = rls.value > 0 ? Math.round(rls.value) : null;
        const done    = holes.length >= 18 || (!holes.length && strokes > 0);
        let   disp    = rls.displayValue;
        if (!disp || disp === '-') disp = '–';

        rounds.push({ n, holes, strokes, done, disp });
      }

      // Total to-par display
      const scoreNum  = parseInt(c.score);
      const totalScore = isNaN(scoreNum) ? 'E'
        : scoreNum === 0 ? 'E'
        : scoreNum > 0   ? `+${scoreNum}`
        : `${scoreNum}`;

      // Thru — use ESPN's shortDetail first ("Thru 7", "F"), then derive from hole data.
      // This handles all 4 rounds, not just R4.
      const statusDetail = c.status?.type?.shortDetail || '';
      let thru = '–';
      const thruMatch = statusDetail.match(/^Thru\s+(\d+)$/i);
      if (thruMatch) {
        thru = thruMatch[1]; // e.g. "7"
      } else if (/^F$/i.test(statusDetail) || statusDetail === 'Final') {
        thru = 'F';
      } else {
        // Derive from hole data: find the latest round in progress
        const activeRound = [...rounds].reverse().find(r => r.holes.length > 0 && !r.done);
        const lastDoneRound = [...rounds].reverse().find(r => r.done);
        if (activeRound) {
          thru = `${activeRound.holes.length}`;
        } else if (lastDoneRound) {
          thru = 'F';
        }
      }

      // Tee time — only for players who haven't started any holes
      const hasStarted = rounds.some(r => r.holes.length > 0 || r.strokes);
      const teeTime = !hasStarted ? (teeTimeMap[c.id] || null) : null;

      return {
        id:   c.id || athlete.id || String(idx),
        name: athlete.displayName || 'Unknown',
        pos:  c.order || idx + 1,
        totalScore,
        rounds,
        thru,
        teeTime,
      };
    });

    // Attach fantasy scores
    const { sc: fs, tournDone } = calcFantasy(players);
    players.forEach(p => {
      const f = fs[p.id] || {};
      const projFinish = f.projFinish || 0;
      const confirmed  = +(f.total || 0);
      p.fantasy = {
        total:      +confirmed.toFixed(1),
        holes:      +(f.holes  || 0).toFixed(1),
        low:        f.low     || 0,
        lowTourn:   f.lowTourn || 0,
        leader:     f.leader  || 0,
        finish:     f.finish  || 0,
        projFinish,
        projected:  +(confirmed + (tournDone ? 0 : projFinish)).toFixed(1),
      };
    });

    const result = { players, tournament: event.name, status: statusText, tournamentDone: tournDone };
    lbCache = { data: result, t: Date.now() };
    res.json(result);
  } catch (err) {
    console.error('ESPN error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/dashboard', (req, res) => res.sendFile(path.join(__dirname, 'dashboard.html')));

// ── Dashboard proxy routes ─────────────────────────────────────────────────────
const dCache = {};
const D_TTL = 90_000;

async function dFetch(k, url, opts = {}) {
  if (dCache[k]?.d && Date.now() - dCache[k].t < D_TTL) return dCache[k].d;
  const r = await axios.get(url, { timeout: 12000, ...opts });
  dCache[k] = { d: r.data, t: Date.now() };
  return r.data;
}

function dRoute(path, key, url, opts = {}) {
  app.get(path, async (_, res) => {
    try { res.json(await dFetch(key, url, opts)); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });
}

dRoute('/api/dash/market',          'mkt',  'https://query2.finance.yahoo.com/v8/finance/chart/%5EGSPC?interval=1d&range=1d');
dRoute('/api/dash/mlb',             'dmlb', 'https://site.api.espn.com/apis/site/v2/sports/baseball/mlb/scoreboard');
dRoute('/api/dash/nba/scoreboard',  'dnba', 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard');
dRoute('/api/dash/nba/west',        'nbaw', 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/standings?group=conference');
dRoute('/api/dash/warriors',        'gsw',  'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/teams/9/schedule');
dRoute('/api/dash/raiders',         'lvr',  'https://site.api.espn.com/apis/site/v2/sports/football/nfl/teams/13/schedule');
dRoute('/api/dash/f1/drivers',      'f1d',  'https://api.jolpi.ca/ergast/f1/current/driverStandings.json');
dRoute('/api/dash/f1/constructors', 'f1c',  'https://api.jolpi.ca/ergast/f1/current/constructorStandings.json');
dRoute('/api/dash/f1/lastrace',     'f1r',  'https://api.jolpi.ca/ergast/f1/current/last/results.json');
dRoute('/api/dash/f1/schedule',     'f1sch','https://api.jolpi.ca/ergast/f1/current.json');

// Aggregate news from multiple ESPN sport-specific endpoints
app.get('/api/dash/news', async (_, res) => {
  if (dCache.dnews?.d && Date.now() - dCache.dnews.t < D_TTL) return res.json(dCache.dnews.d);
  try {
    const urls = [
      'https://site.api.espn.com/apis/site/v2/sports/baseball/mlb/news?limit=8',
      'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/news?limit=8',
      'https://site.api.espn.com/apis/site/v2/sports/football/nfl/news?limit=6',
      'https://site.api.espn.com/apis/site/v2/sports/golf/pga/news?limit=5',
      'https://site.api.espn.com/apis/site/v2/sports/racing/f1/news?limit=4',
    ];
    const results = await Promise.allSettled(urls.map(u => axios.get(u, { timeout: 8000 })));
    const articles = [];
    for (const r of results) {
      if (r.status === 'fulfilled') articles.push(...(r.value.data.articles || []));
    }
    const result = { articles };
    dCache.dnews = { d: result, t: Date.now() };
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Sumo: most recent completed basho results + next basho date
app.get('/api/dash/sumo', async (_, res) => {
  if (dCache.sumo?.d && Date.now() - dCache.sumo.t < 3600_000) return res.json(dCache.sumo.d);
  try {
    // Find most recent completed basho and next upcoming one
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth() + 1;
    // Basho months: 1, 3, 5, 7, 9, 11
    const bashoMonths = [1, 3, 5, 7, 9, 11];

    // Build list of recent + upcoming basho IDs to check
    const toCheck = [];
    for (let y = year - 1; y <= year + 1; y++) {
      for (const m of bashoMonths) {
        toCheck.push(`${y}${String(m).padStart(2,'0')}`);
      }
    }

    // Find most recent completed and next upcoming
    let lastBasho = null, nextBasho = null;
    for (const id of toCheck) {
      try {
        const r = await axios.get(`https://sumo-api.com/api/basho/${id}`, { timeout: 6000 });
        const b = r.data;
        if (!b.startDate) continue;
        const start = new Date(b.startDate);
        const end   = new Date(b.endDate);
        // Skip stub entries (zero/invalid dates)
        if (start.getFullYear() < 2000) continue;
        if (end < now) lastBasho = { id, ...b };
        else if (start > now && !nextBasho) nextBasho = { id, ...b };
      } catch {}
    }

    if (!lastBasho) return res.json({ error: 'No basho data' });

    // Fetch banzuke for last basho to get win records
    const banz = await axios.get(`https://sumo-api.com/api/basho/${lastBasho.id}/banzuke/Makuuchi`, { timeout: 8000 });
    const allRikishi = [...(banz.data.east || []), ...(banz.data.west || [])];

    // Count wins from record array (15 days)
    const standings = allRikishi.map(r => {
      const wins = (r.record || []).filter(d => d.result === 'win').length;
      const losses = (r.record || []).filter(d => d.result === 'loss').length;
      return { name: r.shikonaEn, rank: r.rank, wins, losses };
    }).sort((a, b) => b.wins - a.wins || a.losses - b.losses).slice(0, 10);

    const result = {
      lastBasho: {
        id: lastBasho.id,
        location: lastBasho.location,
        startDate: lastBasho.startDate,
        endDate: lastBasho.endDate,
        winner: lastBasho.yusho?.find(y => y.type === 'Makuuchi')?.shikonaEn || '?',
      },
      nextBasho: nextBasho ? {
        startDate: nextBasho.startDate,
        endDate: nextBasho.endDate,
        location: nextBasho.location,
      } : null,
      standings,
    };
    dCache.sumo = { d: result, t: Date.now() };
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// MLB season HR leaders
app.get('/api/dash/mlb/hr-leaders', async (_, res) => {
  try {
    const year = new Date().getFullYear();
    const d = await dFetch('hrLeaders',
      `https://statsapi.mlb.com/api/v1/stats?stats=season&group=hitting&gameType=R&season=${year}&limit=10&sortStat=homeRuns`);
    res.json(d);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Giants: last completed game + next game with probable pitchers
app.get('/api/dash/giants', async (_, res) => {
  try {
    const past  = new Date(Date.now() - 14 * 86400000).toISOString().slice(0, 10);
    const end   = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
    const today = new Date().toISOString().slice(0, 10);
    const d = await dFetch('giants',
      `https://statsapi.mlb.com/api/v1/schedule?teamId=137&sportId=1&startDate=${past}&endDate=${end}&hydrate=probablePitcher,team,linescore`);
    res.json(d);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Warriors last completed game summary (score + leaders)
app.get('/api/dash/warriors/game', async (_, res) => {
  if (dCache.gswGame?.d && Date.now() - dCache.gswGame.t < D_TTL) return res.json(dCache.gswGame.d);
  try {
    const sched = await dFetch('gsw', 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/teams/9/schedule');
    const events = sched.events || [];
    // Most recent completed or in-progress game
    const now = Date.now();
    const active = events.find(e => e.competitions?.[0]?.status?.type?.state === 'in');
    const done   = [...events].filter(e => e.competitions?.[0]?.status?.type?.completed).pop();
    const target = active || done;
    if (!target) return res.json({ game: null });
    const sum = await axios.get(
      `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event=${target.id}`,
      { timeout: 10000 }
    );
    const result = { game: target, summary: sum.data };
    dCache.gswGame = { d: result, t: Date.now() };
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// NBA leading scorers (today or yesterday)
app.get('/api/dash/nba/leaders', async (_, res) => {
  if (dCache.nbaL?.d && Date.now() - dCache.nbaL.t < D_TTL) return res.json(dCache.nbaL.d);
  try {
    let events = [];
    let label = 'Today';
    const sb = await dFetch('dnba', 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard');
    events = (sb.events || []).filter(e => {
      const state = e.competitions?.[0]?.status?.type?.state;
      return state === 'in' || e.competitions?.[0]?.status?.type?.completed;
    });
    if (!events.length) {
      const yDate = new Date(Date.now() - 86400000).toISOString().slice(0,10).replace(/-/g,'');
      const ySB = await axios.get(
        `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=${yDate}`,
        { timeout: 10000 }
      );
      events = (ySB.data.events || []).filter(e => e.competitions?.[0]?.status?.type?.completed);
      label = 'Yesterday';
    }
    const leaders = [];
    for (const ev of events) {
      const comp = ev.competitions?.[0];
      if (!comp) continue;
      for (const team of comp.competitors || []) {
        const pl = team.leaders?.find(l => l.name === 'points' || l.abbreviation === 'PTS');
        const rl = team.leaders?.find(l => l.name === 'rebounds' || l.abbreviation === 'REB');
        const al = team.leaders?.find(l => l.name === 'assists' || l.abbreviation === 'AST');
        if (pl?.leaders?.[0]) {
          leaders.push({
            name:   pl.leaders[0].athlete?.shortName || pl.leaders[0].athlete?.displayName || '?',
            team:   team.team?.abbreviation || '?',
            pts:    pl.leaders[0].displayValue,
            reb:    rl?.leaders?.[0]?.displayValue || '—',
            ast:    al?.leaders?.[0]?.displayValue || '—',
            game:   `${comp.competitors.find(c=>c.homeAway==='away')?.team?.abbreviation}@${comp.competitors.find(c=>c.homeAway==='home')?.team?.abbreviation}`,
          });
        }
      }
    }
    leaders.sort((a, b) => parseFloat(b.pts) - parseFloat(a.pts));
    const result = { leaders, label };
    dCache.nbaL = { d: result, t: Date.now() };
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// MLB home runs today with distance from play-by-play
app.get('/api/dash/mlb/homeruns', async (_, res) => {
  if (dCache.hruns?.d && Date.now() - dCache.hruns.t < 180_000) return res.json(dCache.hruns.d);
  try {
    const today = new Date().toISOString().slice(0, 10);
    const sched = await axios.get(`https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=${today}`, { timeout: 10000 });
    const games = (sched.data.dates?.[0]?.games || [])
      .filter(g => g.status?.abstractGameState !== 'Preview');

    const allHRs = [];
    await Promise.all(games.map(async game => {
      try {
        const pbp = await axios.get(`https://statsapi.mlb.com/api/v1/game/${game.gamePk}/playByPlay`, { timeout: 10000 });
        for (const play of pbp.data.allPlays || []) {
          if (play.result?.event === 'Home Run') {
            const dist = play.hitData?.totalDistance || null;
            const desc = play.result?.description || '';
            const m = !dist && desc.match(/(\d{3,4})\s*feet/i);
            allHRs.push({
              batter: play.matchup?.batter?.fullName || 'Unknown',
              team: play.about?.isTopInning
                ? game.teams?.away?.team?.abbreviation
                : game.teams?.home?.team?.abbreviation,
              dist: dist || (m ? parseInt(m[1]) : null),
            });
          }
        }
      } catch {}
    }));

    const totals = {};
    allHRs.forEach(h => { totals[h.batter] = (totals[h.batter] || 0) + 1; });
    allHRs.forEach(h => { h.total = totals[h.batter]; });
    allHRs.sort((a, b) => (b.dist || 0) - (a.dist || 0));

    const result = { homeruns: allHRs };
    dCache.hruns = { d: result, t: Date.now() };
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.listen(PORT, () => {
  console.log(`Golf Draft running at http://localhost:${PORT}`);
  if (!ODDS_API_KEY) console.warn('WARNING: ODDS_API_KEY not set');
});
