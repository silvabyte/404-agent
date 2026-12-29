// 404-agent site. No framework: a tiny drum synth, a pad grid, and three demos.

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const still = matchMedia("(prefers-reduced-motion: reduce)").matches;

// ------------------------------------------------------------------ sound
// Everything is synthesised; nothing to download. Demos only make sound with the toggle on.
// Clicking a pad always plays it: that's a direct ask.

const audio = (() => {
  let ctx = null, out = null, noiseBuf = null;
  let enabled = false;
  const init = () => {
    if (ctx) return ctx;
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    out = ctx.createDynamicsCompressor();
    out.threshold.value = -14; out.ratio.value = 4;
    const g = ctx.createGain(); g.gain.value = 0.8;
    out.connect(g).connect(ctx.destination);
    noiseBuf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
    const d = noiseBuf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    return ctx;
  };
  const env = (t, peak, a, dcy) => {
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + a);
    g.gain.exponentialRampToValueAtTime(0.0001, t + a + dcy);
    return g;
  };
  const noise = (t, dur) => { const s = ctx.createBufferSource(); s.buffer = noiseBuf; s.start(t, Math.random() * 0.5); s.stop(t + dur); return s; };
  const filt = (type, f, q = 0.7) => { const b = ctx.createBiquadFilter(); b.type = type; b.frequency.value = f; b.Q.value = q; return b; };
  const osc = (t, type, f0, f1, sweep, dur) => {
    const o = ctx.createOscillator(); o.type = type;
    o.frequency.setValueAtTime(f0, t);
    if (f1) o.frequency.exponentialRampToValueAtTime(f1, t + sweep);
    o.start(t); o.stop(t + dur); return o;
  };
  // A little tape grit on the "dusty" sounds.
  const shaper = (() => { let ws; return () => { if (ws) return ws; ws = ctx.createWaveShaper(); const c = new Float32Array(1024); for (let i = 0; i < 1024; i++) { const x = i / 512 - 1; c[i] = Math.tanh(2.2 * x); } ws.curve = c; ws.connect(out); return ws; }; })();

  const voices = {
    kick(t, v = 1, semis = 0) {
      const k = Math.pow(2, semis / 12);
      osc(t, "sine", 150 * k, 46 * k, 0.09, 0.6).connect(env(t, 0.95 * v, 0.003, 0.42)).connect(shaper());
      noise(t, 0.02).connect(filt("highpass", 2500)).connect(env(t, 0.12 * v, 0.001, 0.015)).connect(out);
    },
    snare(t, v = 1) {
      osc(t, "triangle", 230, 170, 0.06, 0.2).connect(env(t, 0.42 * v, 0.002, 0.11)).connect(out);
      noise(t, 0.3).connect(filt("bandpass", 1900, 0.6)).connect(env(t, 0.5 * v, 0.002, 0.19)).connect(shaper());
    },
    hat(t, v = 1) { noise(t, 0.08).connect(filt("highpass", 7600)).connect(env(t, 0.22 * v, 0.001, 0.045)).connect(out); },
    rim(t, v = 1) {
      osc(t, "square", 1700, 0, 0, 0.05).connect(filt("bandpass", 1800, 3)).connect(env(t, 0.3 * v, 0.001, 0.03)).connect(out);
    },
    clap(t, v = 1) {
      for (const dt of [0, 0.011, 0.022]) noise(t + dt, 0.2).connect(filt("bandpass", 1300, 1.2)).connect(env(t + dt, 0.35 * v, 0.001, dt === 0.022 ? 0.16 : 0.012)).connect(out);
    },
    perc(t, v = 1, f = 520) { osc(t, "sine", f * 1.4, f, 0.03, 0.3).connect(env(t, 0.38 * v, 0.002, 0.2)).connect(out); },
    keys(t, v = 1, f = 220) {
      for (const [m, a] of [[1, 0.22], [2, 0.08], [3.01, 0.04]]) osc(t, "sine", f * m, 0, 0, 1.3).connect(filt("lowpass", 1800)).connect(env(t, a * v, 0.01, 1.1)).connect(shaper());
    },
    // A slice of a made-up dusty loop: each slice is a different small chord stab + hit.
    slice(t, v = 1, i = 0) {
      const roots = [196, 233, 175, 262, 196, 147, 220, 165];
      voices.keys(t, 0.8 * v, roots[i % 8]);
      (i % 2 ? voices.snare : voices.kick)(t, 0.55 * v);
      if (i % 4 === 3) voices.hat(t + 0.16, 0.6);
    },
    verb(t, v = 1) {
      voices.snare(t, v);
      noise(t, 1.6).connect(filt("bandpass", 2400, 0.4)).connect(env(t, 0.12 * v, 0.04, 1.4)).connect(out);
    },
  };

  return {
    get on() { return enabled; },
    set(on) { enabled = on; if (on) init().resume(); },
    // demo: only if on. force: a direct click.
    play(name, { force = false, v = 1, arg, at = 0 } = {}) {
      if (!enabled && !force) return;
      init(); if (ctx.state !== "running") ctx.resume();
      const fn = voices[name]; if (fn) fn(ctx.currentTime + 0.005 + at, v, arg);
    },
  };
})();

const soundBtn = $("#sound");
soundBtn.addEventListener("click", () => {
  const on = soundBtn.getAttribute("aria-pressed") !== "true";
  soundBtn.setAttribute("aria-pressed", String(on));
  audio.set(on);
  if (on) audio.play("rim");
});

// ------------------------------------------------------------------ the glyph: a boom bap on 16 pads

(() => {
  const g = $("#glyph");
  const cells = Array.from({ length: 16 }, () => g.appendChild(document.createElement("i")));
  if (still) { [12, 5, 2].forEach((i) => cells[i].classList.add("lit")); return; }
  // pads 13 (kick), 14 (snare), 1-4 (hats) lit on the hit, like the unit's pads
  const seq = [[12, 0], null, [3], null, [13, 1], null, [3], [12], [3], null, [12, 2], null, [13, 3], null, [3], [9]];
  let step = 0;
  setInterval(() => {
    cells.forEach((c) => c.classList.remove("lit"));
    const hits = seq[step % 16]; if (hits) hits.forEach((i) => cells[i].classList.add("lit"));
    step++;
  }, 60000 / 92 / 4);
})();

// ------------------------------------------------------------------ tabs and copy

function tabs(name, onChange) {
  const bar = $(`[data-tabs="${name}"]`);
  const panels = $(`[data-panels="${name}"]`);
  bar.addEventListener("click", (e) => {
    const t = e.target.closest(".tab"); if (!t || t.getAttribute("aria-selected") === "true") return;
    select(t.dataset.tab);
  });
  bar.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    const all = $$(".tab", bar); const i = all.findIndex((t) => t.getAttribute("aria-selected") === "true");
    const next = all[(i + (e.key === "ArrowRight" ? 1 : all.length - 1)) % all.length];
    next.focus(); select(next.dataset.tab);
  });
  function select(id) {
    $$(".tab", bar).forEach((t) => { const on = t.dataset.tab === id; t.setAttribute("aria-selected", String(on)); t.tabIndex = on ? 0 : -1; });
    if (panels) $$("[data-panel]", panels).forEach((p) => { p.hidden = p.dataset.panel !== id; });
    onChange?.(id);
  }
  $$(".tab", bar).forEach((t) => { t.tabIndex = t.getAttribute("aria-selected") === "true" ? 0 : -1; });
  return select;
}

tabs("setup");
$$(".copy").forEach((b) => b.addEventListener("click", async () => {
  // Terminal boxes: copy the commands only. Agent box: copy the sentence.
  const lines = $("pre", b.parentElement).innerText.split("\n");
  const cmds = lines.filter((l) => l.startsWith("$ ")).map((l) => l.slice(2).replace(/\s+#.*$/, ""));
  const text = (cmds.length ? cmds : lines).join("\n").trim();
  try { await navigator.clipboard.writeText(text); b.textContent = "copied"; b.classList.add("done"); }
  catch { b.textContent = "select it"; }
  setTimeout(() => { b.textContent = "copy"; b.classList.remove("done"); }, 1600);
}));

fetch("https://api.github.com/repos/silvabyte/404-agent").then((r) => r.ok ? r.json() : null).then((j) => {
  if (j && j.stargazers_count > 0) $("#stars").textContent = j.stargazers_count.toLocaleString("en-US");
}).catch(() => {});

// ------------------------------------------------------------------ the unit (pads + lcd)

const unit = (() => {
  const padsEl = $("#pads"), lcd = $("#lcd"), wave = $("#wave"), bankEl = $("#bank"), savedEl = $("#saved");
  const cx = wave.getContext("2d");
  let bank = "A", pads = [];
  const els = Array.from({ length: 16 }, (_, i) => {
    const b = document.createElement("button");
    b.className = "pad"; b.innerHTML = `<span></span>`;
    b.addEventListener("click", () => hit(i, true));
    padsEl.appendChild(b); return b;
  });
  function render() {
    bankEl.textContent = `bank ${bank.toLowerCase()}`;
    els.forEach((el, i) => {
      const p = pads[i] || {};
      el.firstChild.textContent = `${bank}${i + 1}`;
      el.className = "pad" + (p.sound ? " has" : "") + (p.fresh ? " new" : "") + (p.sel ? " sel" : "");
      el.setAttribute("aria-label", `pad ${bank}${i + 1}${p.label ? ", " + p.label : ""}`);
    });
  }
  function hit(i, force = false) {
    const el = els[i], p = pads[i];
    el.classList.add("hit"); setTimeout(() => el.classList.remove("hit"), 110);
    if (p?.sound) audio.play(p.sound, { force, arg: p.arg, v: p.v ?? 1 });
    else if (force) audio.play("rim", { force, v: 0.25 });
  }
  function lcdText(a, b = "") { $(".l1", lcd).textContent = a; $(".l2", lcd).textContent = b; }
  function clearWave() { cx.clearRect(0, 0, wave.width, wave.height); }
  function drawWave(fn) { clearWave(); fn(cx, wave.width, wave.height); }
  return {
    load(b, p) { bank = b; pads = p; render(); },
    set(i, patch) { pads[i] = { ...(pads[i] || {}), ...patch }; render(); },
    hit, lcdText, drawWave, clearWave,
    saved(t) { savedEl.innerHTML = t ? `<b>&#9670;</b> ${t}` : ""; },
  };
})();

// A deterministic dusty-loop waveform, so it looks the same each time.
function loopShape(n) {
  let s = 7; const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const hitsAt = [0, 0.13, 0.25, 0.38, 0.5, 0.62, 0.69, 0.81];
  return Array.from({ length: n }, (_, i) => {
    const x = i / n; let a = 0.08 + rnd() * 0.07;
    for (const h of hitsAt) { const d = x - h; if (d >= 0 && d < 0.1) a = Math.max(a, (1 - d / 0.1) ** 2 * (0.75 + rnd() * 0.25)); }
    return a;
  });
}
const CHOPS = [0, 0.13, 0.25, 0.38, 0.5, 0.62, 0.69, 0.81];
function paintWave(cx, w, h, { chops = 0, color = "#ff5a1f" } = {}) {
  const data = loopShape(130), bw = w / data.length;
  data.forEach((a, i) => {
    const y = a * (h - 4);
    cx.fillStyle = color; cx.globalAlpha = 0.85;
    cx.fillRect(i * bw, (h - y) / 2, Math.max(1, bw - 1.4), y);
  });
  cx.globalAlpha = 1; cx.fillStyle = "#f0eeea";
  CHOPS.slice(0, chops).forEach((c) => cx.fillRect(Math.round(c * w), 0, 2, h));
}
function paintEnv(cx, w, h, decay = 0.35) {
  cx.fillStyle = "#ff5a1f";
  for (let x = 0; x < w; x += 3) {
    const t = x / w; const a = Math.exp(-t / decay) * Math.abs(Math.sin(t * 60 * (1 - t * 0.6)) * 0.6 + 0.4);
    const y = a * (h - 4); cx.fillRect(x, (h - y) / 2, 2, y);
  }
}
function paintSteps(cx, w, h, rows) {
  const cw = w / 16, rh = h / rows.length;
  rows.forEach((r, ri) => r.forEach((on, i) => { cx.fillStyle = on ? "#ff5a1f" : "#2a1a12"; cx.fillRect(i * cw + 1, ri * rh + 1, cw - 3, rh - 3); }));
}

// ------------------------------------------------------------------ prompt demos

const P = (sound, label, extra = {}) => ({ sound, label, ...extra });
const BANK_A = () => [P("hat", "hat"), P("hat", "open hat", { v: 0.7 }), P("perc", "perc"), P("rim", "rim"), {}, P("clap", "clap"), {}, {}, P("keys", "keys", { arg: 220 }), P("keys", "keys", { arg: 262 }), {}, {}, P("kick", "kick"), P("snare", "snare"), P("snare", "ghost", { v: 0.35 }), {}];

const SCENES = {
  chop: {
    bank: "B",
    pads: () => [P("slice", "dusty loop", { arg: 0, sel: true }), ...Array.from({ length: 15 }, () => ({}))],
    lcd: ["b1 dusty-loop-92", ""],
    you: "chop the loop on B1 at the hits into 8.",
    steps: [
      { tool: "analyze_sample", args: "B1", res: "8 strong transients, loop tempo about 92 bpm", fx: () => { unit.lcdText("b1 dusty-loop-92", "92 bpm"); unit.drawWave((c, w, h) => paintWave(c, w, h)); } },
      { tool: "chop_pad", args: "B1, 8 slices, at the hits", res: "change #12 saved", fx: async (live) => {
        unit.lcdText("b1 chop 8", "cut at the hits");
        for (let n = 1; n <= 8; n++) { if (!live()) return; unit.drawWave((c, w, h) => paintWave(c, w, h, { chops: n })); audio.play("slice", { arg: n - 1, v: 0.7 }); unit.hit(0); await sleep(220); }
        unit.saved("#12 saved");
      } },
    ],
    reply: "B1 is cut into 8 at the hits. rather have even slices? say so, or undo.",
  },
  sound: {
    bank: "A",
    pads: BANK_A,
    lcd: ["project 1", "92 bpm"],
    you: "make a dusty 808 kick on A5 and tune it down two semitones.",
    steps: [
      { tool: "make_sound", args: "sine 150\u219246 Hz, noise click, saturate", res: "kick-dusty.wav, 0.8 s", fx: () => { unit.lcdText("make sound", "kick-dusty.wav"); unit.drawWave((c, w, h) => paintEnv(c, w, h)); } },
      { tool: "load_sample", args: "A5 \u2190 kick-dusty.wav", res: "change #13 saved", fx: () => { unit.set(4, P("kick", "kick-dusty", { fresh: true, sel: true })); unit.lcdText("a5 kick-dusty", "loaded"); unit.hit(4); unit.saved("#13 saved"); } },
      { tool: "set_pad", args: "A5, pitch -2", res: "change #14 saved", fx: () => { unit.set(4, { arg: -2 }); unit.lcdText("a5 kick-dusty", "pitch -2"); unit.drawWave((c, w, h) => paintEnv(c, w, h, 0.5)); unit.hit(4); unit.saved("#14 saved"); } },
    ],
    reply: "A5 has a dusty 808, two semitones down. hit it.",
  },
  pattern: {
    bank: "A",
    pads: BANK_A,
    lcd: ["pattern a1", "92 bpm"],
    you: "write a half-time variation of pattern A1 and play it.",
    steps: [
      { tool: "read_pattern", args: "A1", res: "1 bar: kick, snare, hats", fx: () => { unit.lcdText("pattern a1", ""); unit.drawWave((c, w, h) => paintSteps(c, w, h, PAT_A1)); } },
      { tool: "write_pattern", args: "A2, half-time", res: "change #15 saved", fx: () => { unit.lcdText("pattern a2", "half-time"); unit.drawWave((c, w, h) => paintSteps(c, w, h, PAT_A2)); unit.saved("#15 saved"); } },
      { tool: "play_pattern", args: "A2, 2 loops", res: "playing on the unit", fx: () => playOnUnit(PAT_A2, 2) },
    ],
    reply: "A2 is A1 at half time: snare on 3, kick spread out. want them chained?",
  },
  fx: {
    bank: "A",
    pads: BANK_A,
    lcd: ["bus 3", "off"],
    you: "put SX Reverb on bus 3.",
    steps: [
      { tool: "set_effect", args: "bus3, SX Reverb, on", res: "bus3: SX Reverb (37), on. change #16 saved", fx: () => {
        unit.lcdText("bus 3  sx reverb", "on");
        unit.drawWave((c, w, h) => paintEnv(c, w, h, 0.9));
        unit.set(13, { sound: "verb" }); unit.hit(13); unit.saved("#16 saved");
      } },
    ],
    reply: "SX Reverb is on bus 3. the unit can't report effect settings, so undo puts back what I set.",
  },
  kit: {
    bank: "C",
    pads: () => Array.from({ length: 16 }, () => ({})),
    lcd: ["bank c", "empty"],
    you: "load every sample in ~/kits/dusty onto bank C.",
    steps: [
      { tool: "load_kit", args: "~/kits/dusty \u2192 C1", res: "12 samples on C1..C12, one change (#17)", fx: async (live) => {
        const kit = ["kick", "snare", "hat", "rim", "clap", "perc", "kick", "snare", "keys", "keys", "perc", "hat"];
        unit.lcdText("load kit", "~/kits/dusty");
        for (let i = 0; i < 12; i++) { if (!live()) return; unit.set(i, P(kit[i], kit[i], { fresh: true, arg: kit[i] === "keys" ? 196 + i * 12 : kit[i] === "perc" ? 380 + i * 30 : undefined })); unit.hit(i); await sleep(110); }
        unit.lcdText("bank c", "12 pads"); unit.saved("#17 saved");
      } },
    ],
    reply: "bank C is loaded. one undo takes the whole kit back off.",
  },
};

// Rows: hat, snare, kick. 1 = on, 0.4 = ghost.
const PAT_A1 = [
  [1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0],
  [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0],
  [1, 0, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0],
];
const PAT_A2 = [
  [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0],
  [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0],
];
const ROW_PAD = [0, 13, 12]; // hat A1, snare A14, kick A13
const ROW_SOUND = ["hat", "snare", "kick"];

let playToken = 0;
async function playOnUnit(rows, loops, bpm = 92) {
  const my = ++playToken; const p16 = 60000 / bpm / 4;
  for (let s = 0; s < 16 * loops; s++) {
    if (my !== playToken) return;
    rows.forEach((r, ri) => { const v = r[s % 16]; if (v) { unit.hit(ROW_PAD[ri]); audio.play(ROW_SOUND[ri], { v }); } });
    await sleep(p16);
  }
}

const log = $("#log");
let sceneToken = 0;
async function runScene(id) {
  const my = ++sceneToken; playToken++;
  const s = SCENES[id];
  unit.load(s.bank, s.pads()); unit.lcdText(...s.lcd); unit.clearWave(); unit.saved("");
  log.innerHTML = `<div class="who"><b>you</b> &rarr; your agent</div><div class="you"><span class="txt"></span><span class="caret"></span></div>`;
  const txt = $(".txt", log);
  if (still) txt.textContent = s.you;
  else for (const ch of s.you) { if (my !== sceneToken) return; txt.textContent += ch; await sleep(18 + Math.random() * 24); }
  await sleep(still ? 0 : 380);
  $(".caret", log)?.remove();
  for (const st of s.steps) {
    if (my !== sceneToken) return;
    const line = document.createElement("div");
    line.className = "line call";
    line.innerHTML = `<span class="t">${st.tool}</span> ${esc(st.args)} <span class="r">${esc(st.res)}</span>`;
    log.appendChild(line); requestAnimationFrame(() => line.classList.add("in"));
    await st.fx?.(() => my === sceneToken);
    await sleep(still ? 0 : 700);
  }
  if (my !== sceneToken) return;
  const r = document.createElement("div"); r.className = "line reply"; r.textContent = s.reply;
  log.appendChild(r); requestAnimationFrame(() => r.classList.add("in"));
}
function esc(s) { return String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]); }

tabs("prompt", runScene);
// Show the unit ready before the demo starts, then run it when it scrolls into view.
unit.load(SCENES.chop.bank, SCENES.chop.pads()); unit.lcdText(...SCENES.chop.lcd);
log.innerHTML = `<div class="who"><b>you</b> &rarr; your agent</div><div class="you"><span class="caret"></span></div>`;
onVisible($("#prompt"), () => runScene("chop"));

// ------------------------------------------------------------------ undo demo

const UNDO = (() => {
  const H = [1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0];
  const S = [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0];
  const K = [1, 0, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0];
  const ghost = S.map((v, i) => v || ([7, 9, 15].includes(i) ? 0.4 : 0));
  const hats16 = H.map((v, i) => (i % 2 ? 0.55 : 1));
  const busy = [1, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 0];
  return [
    { tag: "boom bap", ask: "write a boom bap on A1", rows: [H, S, K], time: "21:04:10" },
    { tag: "ghosts", ask: "add ghost snares", rows: [H, ghost, K], time: "21:05:32" },
    { tag: "16th hats", ask: "hats on every 16th, softer off-beats", rows: [hats16, ghost, K], time: "21:06:47" },
    { tag: "busier kick", ask: "busier kick", rows: [hats16, ghost, busy], time: "21:08:02" },
  ];
})();
let uAt = UNDO.length; // number of applied changes
const ugrid = $("#ugrid"), tape = $("#tape"), uterm = $("#uterm");
const NAMES = ["hat", "snare", "kick"];
ugrid.innerHTML = NAMES.map((n) => `<div class="row"><span class="nm">${n}</span>${"<i class=\"st\"></i>".repeat(16)}</div>`).join("");
const cells = $$(".row", ugrid).map((r) => $$(".st", r));
tape.innerHTML = UNDO.map((c, i) => `<div class="dot" data-i="${i}"><i></i><span>#${i + 1} ${c.tag}</span></div>`).join("");

function renderUndo(changed) {
  const rows = uAt ? UNDO[uAt - 1].rows : [Array(16).fill(0), Array(16).fill(0), Array(16).fill(0)];
  rows.forEach((r, ri) => r.forEach((v, i) => {
    const c = cells[ri][i]; const was = c.className;
    c.className = "st" + (v ? " on" : "") + (v && v < 1 ? " soft" : "");
    if (changed && was.replace(/ ?(now|chg)/g, "") !== c.className) { void c.offsetWidth; c.classList.add("chg"); }
  }));
  $$(".dot", tape).forEach((d, i) => { d.className = "dot" + (i < uAt ? " done" : " gone") + (i === uAt - 1 ? " cur" : ""); });
  $("#uundo").disabled = uAt === 0; $("#uredo").disabled = uAt === UNDO.length;
  const undo = UNDO.slice(0, uAt).reverse(), redo = UNDO.slice(uAt);
  const line = (c, cls) => `  <span class="${cls}">#${UNDO.indexOf(c) + 1}</span>  <span class="ts">2026-12-29 ${c.time}</span>  ${cls === "gone" ? `<span class="gone">write pattern A1 in project 1</span>` : "write pattern A1 in project 1"}`;
  uterm.innerHTML =
    `<span class="p">$ 404-agent changes</span>\n` +
    `<span class="h">Undo stack (${undo.length}, newest first):</span>\n` + undo.map((c) => line(c, "id")).join("\n") + (undo.length ? "\n" : "") +
    `<span class="h">Redo stack (${redo.length}):</span>\n` + redo.map((c) => line(c, "gone")).join("\n") + (redo.length ? "\n" : "") +
    `\n<span class="h">Full history: git -C ~/.404-agent/history log</span>`;
}
renderUndo(false);

$("#uundo").addEventListener("click", () => { if (uAt > 0) { uAt--; renderUndo(true); audio.play("rim", { v: 0.4 }); } });
$("#uredo").addEventListener("click", () => { if (uAt < UNDO.length) { uAt++; renderUndo(true); audio.play("rim", { v: 0.4 }); } });
tape.addEventListener("click", (e) => { const d = e.target.closest(".dot"); if (!d) return; uAt = +d.dataset.i + 1; renderUndo(true); });

let uplaying = 0;
$("#uplay").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  if (uplaying) { uplaying = 0; btn.textContent = "play"; return; }
  if (!audio.on) { soundBtn.click(); }
  const my = uplaying = Date.now(); btn.textContent = "stop";
  const p16 = 60000 / 92 / 4; let s = 0;
  while (uplaying === my && s < 16 * 8) {
    const i = s % 16;
    cells.forEach((row) => row.forEach((c) => c.classList.remove("now")));
    cells.forEach((row) => row[i].classList.add("now"));
    const rows = uAt ? UNDO[uAt - 1].rows : [];
    rows.forEach((r, ri) => { if (r[i]) audio.play(NAMES[ri], { v: r[i] }); });
    s++; await sleep(p16);
  }
  cells.forEach((row) => row.forEach((c) => c.classList.remove("now")));
  if (uplaying === my) { uplaying = 0; btn.textContent = "play"; }
});

// ------------------------------------------------------------------ timing demo

const tl = $("#tl");
const BPM = 90, P16 = 60000 / BPM / 4, MAG = 4; // offsets drawn 4x so 18 ms is visible
// The bar plus half a 16th of lead-in, so early hits on beat 1 have room.
const X = (step) => ((step + 0.6) / 16.6) * 100;
const LANES = [{ n: "hat", y: 0.2 }, { n: "snare", y: 0.5 }, { n: "kick", y: 0.8 }];
// From the simulated player: kick 1 and the "and" of 3, snare 2 and 4, eighth-note hats ~18 ms early.
const GROOVE = (() => {
  let s = 3; const j = () => (((s = (s * 48271) % 2147483647) / 2147483647) - 0.5) * 8;
  const out = [];
  [0, 10].forEach((st) => out.push({ lane: 2, st, off: j() }));
  [4, 12].forEach((st) => out.push({ lane: 1, st, off: j() }));
  [0, 2, 4, 6, 8, 10, 12, 14].forEach((st) => out.push({ lane: 0, st, off: -18 + j() }));
  return out.sort((a, b) => a.st * P16 + a.off - (b.st * P16 + b.off));
})();
(() => {
  let html = "";
  LANES.forEach((l) => { html += `<div class="lane" style="top:${l.y * 100}%"></div><span class="lab" style="top:${l.y * 100}%">${l.n}</span>`; });
  html += `<div class="ln">`;
  for (let i = 0; i <= 16; i++) html += `<div class="gl${i % 4 ? "" : " beat"}" style="left:${X(i)}%"></div>`;
  for (let b = 0; b < 4; b++) html += `<span class="bt" style="left:${X(b * 4)}%">${b + 1}</span>`;
  GROOVE.forEach((h, k) => {
    const x = X(h.st + (h.off * MAG) / P16);
    html += `<div class="hit${h.lane === 0 ? " ahead" : ""}" data-k="${k}" style="left:${x}%;top:${LANES[h.lane].y * 100}%"></div>`;
    if (h.lane === 0 && h.st % 4 === 0) html += `<span class="ms" style="left:${x}%;top:${LANES[0].y * 100}%">${Math.round(h.off)} ms</span>`;
  });
  html += `<div class="head" id="head"></div></div>`;
  tl.innerHTML = html;
})();
const tlInner = $(".ln", tl), head = $("#head");
let tplaying = 0;
$("#tplay").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  if (tplaying) { tplaying = 0; btn.textContent = "play"; head.classList.remove("on"); return; }
  if (!audio.on) soundBtn.click();
  const my = tplaying = Date.now(); btn.textContent = "stop"; head.classList.add("on");
  const bar = 16 * P16;
  for (let loop = 0; loop < 4 && tplaying === my; loop++) {
    const t0 = performance.now();
    GROOVE.forEach((h, k) => {
      const at = h.st * P16 + h.off + 30;
      setTimeout(() => {
        if (tplaying !== my) return;
        audio.play(LANES[h.lane].n, { v: h.lane === 0 ? 0.8 : 1 });
        const el = $(`.hit[data-k="${k}"]`, tlInner); el.classList.add("flash"); setTimeout(() => el.classList.remove("flash"), 90);
      }, Math.max(0, at));
    });
    while (tplaying === my && performance.now() - t0 < bar) {
      head.style.left = `${X(((performance.now() - t0 - 30) / bar) * 16)}%`;
      await new Promise(requestAnimationFrame);
    }
  }
  if (tplaying === my) { tplaying = 0; btn.textContent = "play"; head.classList.remove("on"); }
});

// ------------------------------------------------------------------ drill demo

const TAKES = [
  { score: 69, missed: 4, extra: 1, off: "+11 ms" },
  { score: 81, missed: 2, extra: 1, off: "+7 ms" },
  { score: 94, missed: 1, extra: 0, off: "+3 ms" },
];
$("#takes tbody").innerHTML = TAKES.map((t, i) =>
  `<tr${i === TAKES.length - 1 ? ' class="best"' : ""}><td class="d">take ${i + 1}</td><td style="width:100%"><div class="bar"><b data-w="${t.score}"></b></div></td><td class="pc">${t.score}%</td><td class="n d hide-s">${t.missed}</td><td class="n d hide-s">${t.extra}</td><td class="n d">${t.off}</td></tr>`).join("");
const fillBars = () => $$("#takes .bar b").forEach((b, i) => { b.style.width = "0"; setTimeout(() => { b.style.width = b.dataset.w + "%"; }, 80 + i * 260); });
tabs("watch", (id) => { if (id === "drill") fillBars(); });

// ------------------------------------------------------------------ utils

function onVisible(el, fn) {
  const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) { io.disconnect(); fn(); } }, { threshold: 0.35 });
  io.observe(el);
}
