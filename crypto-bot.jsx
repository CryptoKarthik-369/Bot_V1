import { useState, useEffect, useRef, useCallback } from "react";
import { LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, ReferenceLine } from "recharts";

// ─── Constants ──────────────────────────────────────────────────────────────
const PAIRS = ["BTC_USDT", "ETH_USDT", "SOL_USDT", "BNB_USDT"];
const INITIAL_BALANCE = 10000;

const STRATEGY_PARAMS = {
  MA_FAST: 3,
  MA_SLOW: 7,
  RSI_PERIOD: 7,
  RSI_OVERBOUGHT: 70,
  RSI_OVERSOLD: 30,
  TRADE_SIZE_PCT: 0.15,
};

// ─── Helpers ─────────────────────────────────────────────────────────────────
function sma(arr, n) {
  if (arr.length < n) return null;
  return arr.slice(-n).reduce((a, b) => a + b, 0) / n;
}

function rsi(prices, period = 14) {
  if (prices.length < period + 1) return null;
  let gains = 0, losses = 0;
  for (let i = prices.length - period; i < prices.length; i++) {
    const d = prices[i] - prices[i - 1];
    if (d > 0) gains += d; else losses -= d;
  }
  const avgGain = gains / period, avgLoss = losses / period;
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function fmt(n, decimals = 2) {
  if (n == null) return "—";
  return Number(n).toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

function fmtPct(n) {
  if (n == null) return "—";
  const sign = n >= 0 ? "+" : "";
  return `${sign}${fmt(n, 2)}%`;
}

function pctColor(v) {
  if (v > 0) return "#00ff88";
  if (v < 0) return "#ff4d6d";
  return "#aaa";
}

function uid() {
  return Math.random().toString(36).slice(2, 8).toUpperCase();
}

// ─── API Call ─────────────────────────────────────────────────────────────────
async function fetchPrices(pairs) {
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4-20250514",
        max_tokens: 1000,
        system: `You are a data assistant. Always respond ONLY with a valid JSON object mapping instrument names to their latest trade price as a number. No markdown, no explanation. Example: {"BTC_USDT": 67234.5, "ETH_USDT": 3201.2}`,
        messages: [{ role: "user", content: `Get the latest trade prices for: ${pairs.join(", ")}` }],
        mcp_servers: [{ type: "url", url: "https://mcp.crypto.com/market-data/mcp", name: "cryptodotcom" }],
      }),
    });
    const data = await res.json();
    const text = data.content?.find(b => b.type === "text")?.text || "{}";
    const clean = text.replace(/```json|```/g, "").trim();
    return JSON.parse(clean);
  } catch {
    return null;
  }
}

// ─── Trading Strategy ─────────────────────────────────────────────────────────
function runStrategy(priceHistory, position) {
  const prices = priceHistory.map(p => p.price);
  if (prices.length < STRATEGY_PARAMS.MA_SLOW + 1) return null;

  const fast = sma(prices, STRATEGY_PARAMS.MA_FAST);
  const slow = sma(prices, STRATEGY_PARAMS.MA_SLOW);
  const prevFast = sma(prices.slice(0, -1), STRATEGY_PARAMS.MA_FAST);
  const prevSlow = sma(prices.slice(0, -1), STRATEGY_PARAMS.MA_SLOW);
  const rsiVal = rsi(prices, STRATEGY_PARAMS.RSI_PERIOD);

  const crossUp = prevFast <= prevSlow && fast > slow;
  const crossDown = prevFast >= prevSlow && fast < slow;

  let signal = null;
  if (crossUp && rsiVal < STRATEGY_PARAMS.RSI_OVERBOUGHT && !position) signal = "BUY";
  if (crossDown && rsiVal > STRATEGY_PARAMS.RSI_OVERSOLD && position) signal = "SELL";

  return { signal, fast, slow, rsi: rsiVal };
}

// ─── Main Component ───────────────────────────────────────────────────────────
export default function CryptoBot() {
  const [activePair, setActivePair] = useState("BTC_USDT");
  const [botRunning, setBotRunning] = useState(false);
  const [balance, setBalance] = useState(INITIAL_BALANCE);
  const [positions, setPositions] = useState({});       // pair → {qty, entryPrice}
  const [trades, setTrades] = useState([]);
  const [priceHistory, setPriceHistory] = useState({});  // pair → [{time, price}]
  const [currentPrices, setCurrentPrices] = useState({});
  const [portfolioHistory, setPortfolioHistory] = useState([{ t: Date.now(), v: INITIAL_BALANCE }]);
  const [indicators, setIndicators] = useState({});
  const [loading, setLoading] = useState(false);
  const [lastUpdated, setLastUpdated] = useState(null);
  const [log, setLog] = useState(["System ready. Connect to exchanges."]);
  const intervalRef = useRef(null);
  const balanceRef = useRef(INITIAL_BALANCE);
  const positionsRef = useRef({});
  const priceHistoryRef = useRef({});

  balanceRef.current = balance;
  positionsRef.current = positions;
  priceHistoryRef.current = priceHistory;

  const addLog = useCallback((msg, type = "info") => {
    const prefix = { info: "ℹ", buy: "▲ BUY ", sell: "▼ SELL", warn: "⚠", ok: "✓" }[type] || "•";
    setLog(prev => [`[${new Date().toLocaleTimeString()}] ${prefix}  ${msg}`, ...prev.slice(0, 49)]);
  }, []);

  const tick = useCallback(async () => {
    setLoading(true);
    const prices = await fetchPrices(PAIRS);
    setLoading(false);
    if (!prices) { addLog("Failed to fetch prices", "warn"); return; }

    const now = Date.now();
    setCurrentPrices(prices);
    setLastUpdated(now);

    // Update price history
    const newHist = { ...priceHistoryRef.current };
    PAIRS.forEach(p => {
      if (!prices[p]) return;
      newHist[p] = [...(newHist[p] || []), { time: now, price: prices[p] }].slice(-50);
    });
    setPriceHistory(newHist);
    priceHistoryRef.current = newHist;

    // Calculate indicators
    const newIndicators = {};
    PAIRS.forEach(p => {
      const hist = newHist[p] || [];
      const vals = hist.map(h => h.price);
      newIndicators[p] = {
        fast: sma(vals, STRATEGY_PARAMS.MA_FAST),
        slow: sma(vals, STRATEGY_PARAMS.MA_SLOW),
        rsi: rsi(vals, STRATEGY_PARAMS.RSI_PERIOD),
      };
    });
    setIndicators(newIndicators);

    if (!botRunning) { updatePortfolioValue(prices); return; }

    // Run strategy per pair
    let bal = balanceRef.current;
    const newPositions = { ...positionsRef.current };
    const newTrades = [];

    PAIRS.forEach(p => {
      if (!prices[p]) return;
      const hist = newHist[p] || [];
      const result = runStrategy(hist, newPositions[p]);
      if (!result?.signal) return;

      if (result.signal === "BUY" && bal > 100) {
        const spend = bal * STRATEGY_PARAMS.TRADE_SIZE_PCT;
        const qty = spend / prices[p];
        bal -= spend;
        newPositions[p] = { qty, entryPrice: prices[p] };
        const trade = { id: uid(), pair: p, side: "BUY", price: prices[p], qty, time: now, pnl: null };
        newTrades.push(trade);
        addLog(`${p} @ $${fmt(prices[p])} | Qty: ${fmt(qty, 6)}`, "buy");
      } else if (result.signal === "SELL" && newPositions[p]) {
        const { qty, entryPrice } = newPositions[p];
        const proceeds = qty * prices[p];
        const pnl = proceeds - qty * entryPrice;
        bal += proceeds;
        delete newPositions[p];
        const trade = { id: uid(), pair: p, side: "SELL", price: prices[p], qty, time: now, pnl };
        newTrades.push(trade);
        addLog(`${p} @ $${fmt(prices[p])} | PnL: $${fmt(pnl)}`, "sell");
      }
    });

    if (newTrades.length > 0) {
      setTrades(prev => [...newTrades, ...prev].slice(0, 100));
    }

    setBalance(bal);
    balanceRef.current = bal;
    setPositions(newPositions);
    positionsRef.current = newPositions;
    updatePortfolioValue(prices, bal, newPositions, now);
  }, [botRunning, addLog]);

  function updatePortfolioValue(prices, bal = balanceRef.current, pos = positionsRef.current, t = Date.now()) {
    let openVal = 0;
    Object.entries(pos).forEach(([p, { qty }]) => { if (prices[p]) openVal += qty * prices[p]; });
    const total = bal + openVal;
    setPortfolioHistory(prev => [...prev, { t, v: total }].slice(-100));
  }

  useEffect(() => {
    tick();
    intervalRef.current = setInterval(tick, 12000);
    return () => clearInterval(intervalRef.current);
  }, [tick]);

  // ── Derived Stats ──
  const portfolioVal = portfolioHistory[portfolioHistory.length - 1]?.v || INITIAL_BALANCE;
  const totalPnL = portfolioVal - INITIAL_BALANCE;
  const totalPnLPct = (totalPnL / INITIAL_BALANCE) * 100;
  const closedTrades = trades.filter(t => t.side === "SELL");
  const wins = closedTrades.filter(t => t.pnl > 0).length;
  const winRate = closedTrades.length ? (wins / closedTrades.length) * 100 : 0;
  const openPositionCount = Object.keys(positions).length;

  const chartData = portfolioHistory.map(p => ({
    t: new Date(p.t).toLocaleTimeString(),
    v: parseFloat(p.v.toFixed(2)),
  }));

  const pairHistory = (priceHistory[activePair] || []).map(p => ({
    t: new Date(p.time).toLocaleTimeString(),
    price: parseFloat(p.price.toFixed(2)),
  }));

  const ind = indicators[activePair] || {};

  return (
    <div style={{
      background: "#070a0f",
      minHeight: "100vh",
      color: "#c8d6e5",
      fontFamily: "'JetBrains Mono', 'Fira Code', 'Courier New', monospace",
      fontSize: 12,
      padding: "16px",
      boxSizing: "border-box",
    }}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@300;400;600;700&display=swap');
        ::-webkit-scrollbar { width: 4px; background: #0d1117; }
        ::-webkit-scrollbar-thumb { background: #1e3a2f; border-radius: 4px; }
        .pair-btn { cursor: pointer; padding: 6px 14px; border: 1px solid #1a2a1f; border-radius: 4px; background: transparent; color: #5a8a6a; font-family: inherit; font-size: 11px; transition: all .15s; }
        .pair-btn:hover { border-color: #00ff88; color: #00ff88; }
        .pair-btn.active { border-color: #00ff88; color: #00ff88; background: rgba(0,255,136,.08); }
        .bot-btn { cursor: pointer; border: none; border-radius: 6px; font-family: inherit; font-size: 12px; font-weight: 700; padding: 10px 24px; letter-spacing: 1px; transition: all .2s; }
        .bot-btn.start { background: linear-gradient(135deg, #00ff88, #00cc6a); color: #000; }
        .bot-btn.stop { background: linear-gradient(135deg, #ff4d6d, #cc0033); color: #fff; }
        .bot-btn:hover { transform: translateY(-1px); box-shadow: 0 4px 20px rgba(0,255,136,.3); }
        .card { background: #0d1117; border: 1px solid #1a2430; border-radius: 8px; padding: 16px; }
        .blink { animation: blink 1.4s steps(1) infinite; }
        @keyframes blink { 0%,100%{opacity:1} 50%{opacity:0} }
        .pulse { animation: pulse 2s ease-in-out infinite; }
        @keyframes pulse { 0%,100%{box-shadow:0 0 0 0 rgba(0,255,136,.4)} 50%{box-shadow:0 0 0 6px rgba(0,255,136,0)} }
        .row-hover:hover { background: rgba(0,255,136,.04); }
        .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
        .grid4 { display: grid; grid-template-columns: repeat(4,1fr); gap: 10px; }
        @media(max-width:700px){ .grid4{grid-template-columns:1fr 1fr} .grid2{grid-template-columns:1fr} }
      `}</style>

      {/* ── Header ── */}
      <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", marginBottom:16 }}>
        <div style={{ display:"flex", alignItems:"center", gap:10 }}>
          <div style={{ width:10, height:10, borderRadius:"50%", background: botRunning ? "#00ff88" : "#555", ...(botRunning ? { boxShadow:"0 0 10px #00ff88" } : {}) }} className={botRunning ? "pulse" : ""} />
          <span style={{ fontSize:18, fontWeight:700, color:"#e8f4e8", letterSpacing:2 }}>CRYPTOBOT</span>
          <span style={{ color:"#2a5a3a", fontSize:11 }}>v2.1 · PAPER TRADING</span>
        </div>
        <div style={{ display:"flex", alignItems:"center", gap:12 }}>
          {loading && <span style={{ color:"#00ff88", fontSize:10 }} className="blink">◉ FETCHING</span>}
          {lastUpdated && <span style={{ color:"#2a5a3a" }}>Updated {new Date(lastUpdated).toLocaleTimeString()}</span>}
          <button
            className={`bot-btn ${botRunning ? "stop" : "start"}`}
            onClick={() => {
              setBotRunning(v => {
                const next = !v;
                addLog(next ? "Bot STARTED — MA Crossover + RSI strategy active" : "Bot STOPPED", next ? "ok" : "warn");
                return next;
              });
            }}
          >
            {botRunning ? "⏹ STOP BOT" : "▶ START BOT"}
          </button>
        </div>
      </div>

      {/* ── Stats Row ── */}
      <div className="grid4" style={{ marginBottom:10 }}>
        {[
          { label:"PORTFOLIO", value:`$${fmt(portfolioVal)}`, sub: fmtPct(totalPnLPct), subColor: pctColor(totalPnLPct) },
          { label:"CASH", value:`$${fmt(balance)}`, sub:`${openPositionCount} open pos.`, subColor:"#5a8a6a" },
          { label:"TOTAL P&L", value:`$${fmt(totalPnL)}`, sub: fmtPct(totalPnLPct), subColor: pctColor(totalPnLPct) },
          { label:"WIN RATE", value:`${fmt(winRate, 1)}%`, sub:`${wins}/${closedTrades.length} trades`, subColor:"#5a8a6a" },
        ].map(s => (
          <div key={s.label} className="card">
            <div style={{ color:"#2a5a3a", fontSize:10, letterSpacing:2, marginBottom:6 }}>{s.label}</div>
            <div style={{ fontSize:20, fontWeight:700, color:"#e8f4e8" }}>{s.value}</div>
            <div style={{ color: s.subColor, fontSize:11, marginTop:2 }}>{s.sub}</div>
          </div>
        ))}
      </div>

      {/* ── Price Ticker ── */}
      <div style={{ display:"flex", gap:8, marginBottom:10, flexWrap:"wrap" }}>
        {PAIRS.map(p => {
          const price = currentPrices[p];
          const hist = priceHistory[p] || [];
          const prev = hist.length > 1 ? hist[hist.length - 2]?.price : price;
          const chg = prev && price ? ((price - prev) / prev) * 100 : 0;
          return (
            <button key={p} className={`pair-btn ${activePair === p ? "active" : ""}`} onClick={() => setActivePair(p)}>
              <span style={{ fontWeight:700 }}>{p.replace("_USDT","")}</span>
              <span style={{ margin:"0 6px", color:"#e8f4e8" }}>${price ? fmt(price, 2) : "—"}</span>
              <span style={{ color: pctColor(chg), fontSize:10 }}>{fmtPct(chg)}</span>
              {positions[p] && <span style={{ marginLeft:4, color:"#00ff88" }}>●</span>}
            </button>
          );
        })}
      </div>

      {/* ── Charts Row ── */}
      <div className="grid2" style={{ marginBottom:10 }}>
        {/* Price Chart */}
        <div className="card">
          <div style={{ display:"flex", justifyContent:"space-between", marginBottom:8 }}>
            <span style={{ color:"#2a5a3a", fontSize:10, letterSpacing:2 }}>{activePair} PRICE</span>
            <div style={{ display:"flex", gap:12, fontSize:10 }}>
              <span style={{ color:"#f0a500" }}>MA{STRATEGY_PARAMS.MA_FAST}: <strong>{fmt(ind.fast, 2)}</strong></span>
              <span style={{ color:"#00aaff" }}>MA{STRATEGY_PARAMS.MA_SLOW}: <strong>{fmt(ind.slow, 2)}</strong></span>
              <span style={{ color: ind.rsi > 70 ? "#ff4d6d" : ind.rsi < 30 ? "#00ff88" : "#aaa" }}>RSI: <strong>{fmt(ind.rsi, 1)}</strong></span>
            </div>
          </div>
          <ResponsiveContainer width="100%" height={140}>
            <LineChart data={pairHistory}>
              <XAxis dataKey="t" hide />
              <YAxis domain={["auto","auto"]} hide />
              <Tooltip
                contentStyle={{ background:"#0d1117", border:"1px solid #1a2430", borderRadius:4, fontSize:11, color:"#e8f4e8" }}
                labelStyle={{ color:"#5a8a6a" }}
              />
              <Line type="monotone" dataKey="price" stroke="#00ff88" strokeWidth={1.5} dot={false} />
            </LineChart>
          </ResponsiveContainer>
        </div>

        {/* Portfolio Chart */}
        <div className="card">
          <div style={{ marginBottom:8 }}>
            <span style={{ color:"#2a5a3a", fontSize:10, letterSpacing:2 }}>PORTFOLIO VALUE</span>
          </div>
          <ResponsiveContainer width="100%" height={140}>
            <LineChart data={chartData}>
              <XAxis dataKey="t" hide />
              <YAxis domain={["auto","auto"]} hide />
              <ReferenceLine y={INITIAL_BALANCE} stroke="#1a2430" strokeDasharray="4 4" />
              <Tooltip
                contentStyle={{ background:"#0d1117", border:"1px solid #1a2430", borderRadius:4, fontSize:11, color:"#e8f4e8" }}
                formatter={v => [`$${fmt(v)}`, "Value"]}
              />
              <Line type="monotone" dataKey="v" stroke={totalPnL >= 0 ? "#00ff88" : "#ff4d6d"} strokeWidth={2} dot={false} />
            </LineChart>
          </ResponsiveContainer>
        </div>
      </div>

      {/* ── Bottom Row ── */}
      <div className="grid2">
        {/* Trade Log */}
        <div className="card" style={{ height:220, overflow:"hidden" }}>
          <div style={{ color:"#2a5a3a", fontSize:10, letterSpacing:2, marginBottom:8 }}>TRADE HISTORY</div>
          <div style={{ overflowY:"auto", maxHeight:175 }}>
            {trades.length === 0 ? (
              <div style={{ color:"#1a3a2a", textAlign:"center", paddingTop:40 }}>No trades yet — start the bot</div>
            ) : trades.map(t => (
              <div key={t.id} className="row-hover" style={{ display:"flex", justifyContent:"space-between", padding:"4px 2px", borderBottom:"1px solid #0d1a14" }}>
                <span style={{ color: t.side === "BUY" ? "#00ff88" : "#ff4d6d", width:36 }}>{t.side}</span>
                <span style={{ color:"#5a8a6a", width:80 }}>{t.pair.replace("_USDT","")}/USDT</span>
                <span>${fmt(t.price)}</span>
                {t.pnl != null
                  ? <span style={{ color: pctColor(t.pnl) }}>{t.pnl >= 0 ? "+" : ""}${fmt(t.pnl)}</span>
                  : <span style={{ color:"#1a3a2a" }}>open</span>}
                <span style={{ color:"#1a3a2a", fontSize:10 }}>{new Date(t.time).toLocaleTimeString()}</span>
              </div>
            ))}
          </div>
        </div>

        {/* System Log */}
        <div className="card" style={{ height:220, overflow:"hidden" }}>
          <div style={{ display:"flex", alignItems:"center", gap:8, marginBottom:8 }}>
            <span style={{ color:"#2a5a3a", fontSize:10, letterSpacing:2 }}>SYSTEM LOG</span>
            {botRunning && <span style={{ color:"#00ff88", fontSize:9 }} className="blink">● LIVE</span>}
          </div>
          <div style={{ overflowY:"auto", maxHeight:175 }}>
            {log.map((line, i) => (
              <div key={i} style={{ padding:"2px 0", borderBottom:"1px solid #0d1a14", color: i === 0 ? "#c8d6e5" : "#2a5a3a", fontSize: i === 0 ? 11 : 10 }}>
                {line}
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* ── Open Positions ── */}
      {Object.keys(positions).length > 0 && (
        <div className="card" style={{ marginTop:10 }}>
          <div style={{ color:"#2a5a3a", fontSize:10, letterSpacing:2, marginBottom:8 }}>OPEN POSITIONS</div>
          <div style={{ display:"flex", gap:12, flexWrap:"wrap" }}>
            {Object.entries(positions).map(([pair, { qty, entryPrice }]) => {
              const cur = currentPrices[pair] || entryPrice;
              const pnl = (cur - entryPrice) * qty;
              const pnlPct = ((cur - entryPrice) / entryPrice) * 100;
              return (
                <div key={pair} style={{ background:"#0a1510", border:`1px solid ${pnl >= 0 ? "#1a3a2a" : "#3a1a2a"}`, borderRadius:6, padding:"10px 16px", minWidth:180 }}>
                  <div style={{ fontWeight:700, color:"#e8f4e8", marginBottom:4 }}>{pair.replace("_USDT","")}/USDT</div>
                  <div style={{ color:"#5a8a6a", fontSize:11 }}>Entry: ${fmt(entryPrice)} → ${fmt(cur)}</div>
                  <div style={{ color: pctColor(pnl), fontWeight:700, marginTop:4 }}>
                    {pnl >= 0 ? "+" : ""}${fmt(pnl)} ({fmtPct(pnlPct)})
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ── Strategy Info ── */}
      <div style={{ marginTop:10, padding:"10px 16px", background:"#080c10", border:"1px solid #1a2430", borderRadius:6, display:"flex", gap:24, flexWrap:"wrap" }}>
        <span style={{ color:"#2a5a3a", fontSize:10, letterSpacing:2 }}>STRATEGY:</span>
        <span>MA({STRATEGY_PARAMS.MA_FAST}/{STRATEGY_PARAMS.MA_SLOW}) CROSSOVER</span>
        <span style={{ color:"#2a5a3a" }}>+</span>
        <span>RSI({STRATEGY_PARAMS.RSI_PERIOD}) FILTER</span>
        <span style={{ color:"#2a5a3a" }}>·</span>
        <span>Size: {STRATEGY_PARAMS.TRADE_SIZE_PCT * 100}% per trade</span>
        <span style={{ color:"#2a5a3a" }}>·</span>
        <span>OB/OS: {STRATEGY_PARAMS.RSI_OVERBOUGHT}/{STRATEGY_PARAMS.RSI_OVERSOLD}</span>
        <span style={{ color:"#2a5a3a" }}>·</span>
        <span>Refresh: 12s</span>
        <span style={{ marginLeft:"auto", color:"#1a3a2a", fontSize:10 }}>⚠ PAPER TRADING ONLY — Not financial advice</span>
      </div>
    </div>
  );
}
