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

// ------------------------------------------------------------------ the glyph: a tiny unit that plays a boom bap

(() => {
  const g = $("#glyph");
  // The screen: a fixed waveform, the same one as the favicon.
  const bars = [1, 2.4, 1.4, 3.2, 1, 2, 3.4, 1.2, 2.6, 1, 1.8, 3, 1, 2.2, 1.4, 2.8, 1];
  $(".scr", g).innerHTML = bars.map((b, i) => `<rect x="${1.2 + i * 2.5}" y="${6 - b * 1.4}" width="1.3" height="${b * 2.8}"/>`).join("");
  const pads = $(".gp", g);
  const cells = Array.from({ length: 16 }, () => pads.appendChild(document.createElement("i")));
  cells[0].classList.add("sel");
  if (still) return;
  // pads 13 (kick), 14 (snare), 1-4 (hats) light on the hit, like the unit's pads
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

// Each step is what the assistant does, in plain words, and what came back.
const SCENES = {
  chop: {
    agent: "claude desktop",
    bank: "B",
    pads: () => [P("slice", "dusty loop", { arg: 0, sel: true }), ...Array.from({ length: 15 }, () => ({}))],
    lcd: ["b1 dusty-loop-92", ""],
    you: "chop the loop on B1 at the hits into 8.",
    steps: [
      { did: "looked at the loop on B1", res: "8 hits, about 92 bpm", fx: () => { unit.lcdText("b1 dusty-loop-92", "92 bpm"); unit.drawWave((c, w, h) => paintWave(c, w, h)); } },
      { did: "chopped B1 into 8 at the hits", saved: 12, fx: async (live) => {
        unit.lcdText("b1 chop 8", "cut at the hits");
        for (let n = 1; n <= 8; n++) { if (!live()) return; unit.drawWave((c, w, h) => paintWave(c, w, h, { chops: n })); audio.play("slice", { arg: n - 1, v: 0.7 }); unit.hit(0); await sleep(220); }
        unit.saved("#12 saved");
      } },
    ],
    reply: "B1 is cut into 8 at the hits. rather have even slices? say so, or undo.",
  },
  sound: {
    agent: "claude code",
    bank: "A",
    pads: BANK_A,
    lcd: ["project 1", "92 bpm"],
    you: "make a dusty 808 kick on A5 and tune it down two semitones.",
    steps: [
      { did: "made a kick", res: "a sine sweep, a click of noise, a little drive", fx: () => { unit.lcdText("make sound", "kick-dusty.wav"); unit.drawWave((c, w, h) => paintEnv(c, w, h)); } },
      { did: "loaded it onto A5", saved: 13, fx: () => { unit.set(4, P("kick", "kick-dusty", { fresh: true, sel: true })); unit.lcdText("a5 kick-dusty", "loaded"); unit.hit(4); unit.saved("#13 saved"); } },
      { did: "set A5's pitch to -2", saved: 14, fx: () => { unit.set(4, { arg: -2 }); unit.lcdText("a5 kick-dusty", "pitch -2"); unit.drawWave((c, w, h) => paintEnv(c, w, h, 0.5)); unit.hit(4); unit.saved("#14 saved"); } },
    ],
    reply: "A5 has a dusty 808, two semitones down. hit it.",
  },
  pattern: {
    agent: "opencode",
    bank: "A",
    pads: BANK_A,
    lcd: ["pattern a1", "92 bpm"],
    you: "write a half-time version of pattern A1 and play it.",
    steps: [
      { did: "read pattern A1", res: "1 bar: kick, snare, hats", fx: () => { unit.lcdText("pattern a1", ""); unit.drawWave((c, w, h) => paintSteps(c, w, h, PAT_A1)); } },
      { did: "wrote the half-time version to A2", saved: 15, fx: () => { unit.lcdText("pattern a2", "half-time"); unit.drawWave((c, w, h) => paintSteps(c, w, h, PAT_A2)); unit.saved("#15 saved"); } },
      { did: "playing A2 on the unit", res: "2 loops", fx: () => playOnUnit(PAT_A2, 2) },
    ],
    reply: "A2 is A1 at half time: snare on 3, kick spread out. want them chained?",
  },
  fx: {
    agent: "claude code",
    bank: "A",
    pads: BANK_A,
    lcd: ["bus 3", "off"],
    you: "put SX Reverb on bus 3.",
    steps: [
      { did: "turned on SX Reverb on bus 3", saved: 16, fx: () => {
        unit.lcdText("bus 3  sx reverb", "on");
        unit.drawWave((c, w, h) => paintEnv(c, w, h, 0.9));
        unit.set(13, { sound: "verb" }); unit.hit(13); unit.saved("#16 saved");
      } },
    ],
    reply: "SX Reverb is on bus 3. hit the snare on A14.",
  },
  kit: {
    agent: "opencode",
    bank: "C",
    pads: () => Array.from({ length: 16 }, () => ({})),
    lcd: ["bank c", "empty"],
    you: "load every sample in my dusty kit folder onto bank C.",
    steps: [
      { did: "loaded 12 samples onto C1 to C12", saved: 17, one: true, fx: async (live) => {
        const kit = ["kick", "snare", "hat", "rim", "clap", "perc", "kick", "snare", "keys", "keys", "perc", "hat"];
        unit.lcdText("load kit", "dusty");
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
  log.innerHTML = who(s.agent) + `<div class="you"><span class="txt"></span><span class="caret"></span></div>`;
  if (!(await typeOut($(".txt", log), s.you, () => my === sceneToken))) return;
  $(".caret", log)?.remove();
  for (const st of s.steps) {
    if (my !== sceneToken) return;
    addLine(log, "call", stepHtml(st));
    await st.fx?.(() => my === sceneToken);
    await sleep(still ? 0 : 700);
  }
  if (my !== sceneToken) return;
  addLine(log, "reply", esc(s.reply));
}
const who = (agent) => `<div class="who"><b>you</b> &rarr; ${esc(agent)}</div>`;
const stepHtml = (st) => `${esc(st.did)}` + (st.res ? ` <span class="r">${esc(st.res)}</span>` : "") +
  (st.saved ? ` <span class="sv">&#9670; saved, change ${st.saved}${st.one ? " (one undo)" : ""}</span>` : "");
function addLine(el, cls, html) {
  const line = document.createElement("div");
  line.className = `line ${cls}`; line.innerHTML = html;
  el.appendChild(line); requestAnimationFrame(() => line.classList.add("in"));
  return line;
}
async function typeOut(el, text, live) {
  if (still) { el.textContent = text; return live(); }
  for (const ch of text) { if (!live()) return false; el.textContent += ch; await sleep(18 + Math.random() * 24); }
  await sleep(380);
  return live();
}
function esc(s) { return String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]); }

tabs("prompt", runScene);
// Show the unit ready before the demo starts, then run it when it scrolls into view.
unit.load(SCENES.chop.bank, SCENES.chop.pads()); unit.lcdText(...SCENES.chop.lcd);
log.innerHTML = who(SCENES.chop.agent) + `<div class="you"><span class="caret"></span></div>`;
onVisible($("#prompt"), () => runScene("chop"));

// ------------------------------------------------------------------ "what did I just do?" demo

const wlog = $("#wlog"), wlcd = $("#wlcd"), wsaved = $("#wsaved");
const wpads = Array.from({ length: 16 }, (_, i) => {
  const d = document.createElement("div"); d.className = "pad" + ([0, 2, 12, 13].includes(i) ? " has" : "");
  d.innerHTML = `<span>A${i + 1}</span>`; return $("#wpads").appendChild(d);
});
const wflash = (i) => { wpads[i].classList.add("hit"); setTimeout(() => wpads[i].classList.remove("hit"), 140); };
// What the unit sent, as the assistant reads it back. The two lines that matter are marked.
const SENT = [
  ["21:14:02", "pad A1"],
  ["21:14:03", "pad A3"],
  ["21:14:05", "bus 1: effect on, Lo-fi", true],
  ["21:14:07", "bus 1: CTRL 2 turned to 112", true],
  ["21:14:09", "pad A1"],
];
let whatToken = 0;
async function runWhat() {
  const my = ++whatToken, live = () => my === whatToken;
  const wait = (ms) => sleep(still ? 0 : ms);
  wlcd.classList.remove("ok"); $(".l1", wlcd).textContent = "bus 1  lo-fi"; $(".l2", wlcd).textContent = "on"; wsaved.innerHTML = "";
  wlog.innerHTML = who("claude code") + `<div class="you"><span class="txt"></span><span class="caret"></span></div>`;
  if (!(await typeOut($(".txt", wlog), "I think I turned on some automation by accident. what did I just do?", live))) return;
  $(".caret", wlog)?.remove();
  addLine(wlog, "call", `read what the unit sent in the last minute <span class="r">${SENT.length} events</span>`);
  await wait(500); if (!live()) return;
  const ev = addLine(wlog, "ev", SENT.map(([t, e, hot]) => `<div${hot ? ' class="hot"' : ""}><span class="ts">${t}</span>${esc(e)}</div>`).join(""));
  for (const [, e] of SENT) { const m = /^pad A(\d+)/.exec(e); if (m) wflash(+m[1] - 1); await wait(160); if (!live()) return; }
  await wait(400); if (!live()) return;
  ev.classList.add("marked");
  await wait(700); if (!live()) return;
  addLine(wlog, "reply", "not automation. you switched on Lo-fi on bus 1, then turned up CTRL 2.");
  await wait(1400); if (!live()) return;
  const you2 = document.createElement("div"); you2.className = "you two"; you2.innerHTML = `<span class="txt"></span><span class="caret"></span>`;
  wlog.appendChild(you2);
  if (!(await typeOut($(".txt", you2), "turn it off.", live))) return;
  $(".caret", you2)?.remove();
  addLine(wlog, "call", stepHtml({ did: "turned off the effect on bus 1", saved: 18 }));
  wlcd.classList.add("ok"); $(".l1", wlcd).textContent = "bus 1  fx"; $(".l2", wlcd).textContent = "off"; wsaved.innerHTML = "<b>&#9670;</b> #18 saved";
  audio.play("rim", { v: 0.4 });
  await wait(600); if (!live()) return;
  addLine(wlog, "reply", "bus 1 is clean again. changed your mind? say undo.");
}
wlog.innerHTML = who("claude code") + `<div class="you"><span class="caret"></span></div>`;
$("#wreplay").addEventListener("click", runWhat);
onVisible($("#what"), runWhat);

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
  const kept = UNDO.slice(0, uAt).reverse(), undone = UNDO.slice(uAt).reverse();
  const row = (c, gone) => `<div class="${gone ? "gone" : "id"}"><i>${gone ? "&#9671;" : "&#9670;"}</i><span class="n">#${UNDO.indexOf(c) + 1}</span><span class="ts">${c.time.slice(0, 5)}</span><span class="a">${esc(c.ask)}</span></div>`;
  uterm.innerHTML =
    `<div class="h">saved changes, newest first</div>` + (kept.length ? kept.map((c) => row(c, false)).join("") : `<div class="gone">none. A1 is back to how it was.</div>`) +
    (undone.length ? `<div class="h">undone. redo brings them back</div>` + undone.map((c) => row(c, true)).join("") : "");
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

// ------------------------------------------------------------------ utils

function onVisible(el, fn) {
  const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) { io.disconnect(); fn(); } }, { threshold: 0.35 });
  io.observe(el);
}
