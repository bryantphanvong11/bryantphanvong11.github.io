const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const calm = matchMedia("(prefers-reduced-motion: reduce)");
const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));

/* ---------- Time of day: one number (0 dusk, 1 night) lights the photo and the page ---------- */
const root = document.documentElement;
const slider = $("#time"), flip = $(".flip"), canvas = $("#light");
let time = 0;
let draw = () => {};      // replaced once the photos have loaded
let tween = 0;

function setTime(t) {
  time = clamp(t);
  const night = time >= 0.42;
  slider.value = Math.round(time * 1000);
  slider.setAttribute("aria-valuetext", time < 0.2 ? "Dusk" : time > 0.8 ? "Night, 8:25 PM" : "Getting dark");
  if (root.classList.contains("night") !== night) {
    root.classList.toggle("night", night);
    flip.setAttribute("aria-pressed", night);
    $("span", flip).textContent = night ? "Dusk" : "Night";
    $("meta[name=theme-color]").content = night ? "#0a080c" : "#d6d8e4";
  }
  draw();
}

function glideTo(target, ms = 1400, done) {
  cancelAnimationFrame(tween);
  if (calm.matches) { setTime(target); return done?.(); }
  const from = time, start = performance.now();
  const step = now => {
    const p = clamp((now - start) / ms), e = p * p * (3 - 2 * p);
    setTime(from + (target - from) * e);
    if (p < 1) tween = requestAnimationFrame(step); else done?.();
  };
  tween = requestAnimationFrame(step);
}

let touched = false;
slider.addEventListener("input", () => { touched = true; cancelAnimationFrame(tween); setTime(slider.value / 1000); });
flip.addEventListener("click", () => { touched = true; glideTo(root.classList.contains("night") ? 0 : 1); });

/* ---------- Hero: two aligned photos blended on the GPU, so lamps come on before the sky goes ---------- */
const FRAG = `
precision highp float;
uniform sampler2D dusk, night;
uniform vec2 view, img, focal, mouse, lampL, lampR;
uniform float t, flash, lamp, textEdge;
float bump(vec2 p, vec2 c, float r){ vec2 d=(p-c)*vec2(img.x/img.y,1.); return exp(-dot(d,d)/(r*r)); }
void main(){
  vec2 px = vec2(gl_FragCoord.x, view.y-gl_FragCoord.y);
  float s = max(view.x/img.x, view.y/img.y);
  vec2 uv = (px + focal*(img*s-view))/(img*s);
  vec3 d = texture2D(dusk,uv).rgb, n = texture2D(night,uv).rgb;
  float glow = smoothstep(.35,.85,max(n.r,max(n.g,n.b)));
  float start = mix(.22,.0,glow);
  float k = smoothstep(start, start+.72, t);
  vec3 blue = d*mix(vec3(1.), vec3(.62,.62,.86), smoothstep(0.,.6,t));
  vec3 c = mix(blue, n, k);
  // the cursor carries a lamp once it is dark
  vec2 md = px-mouse; float r = min(view.x,view.y)*.24;
  float l = exp(-dot(md,md)/(r*r))*lamp*smoothstep(.45,.9,t)*smoothstep(textEdge,textEdge+.12,uv.x);
  c += d*vec3(1.,.9,.74)*l*.62;
  // headlights
  float a = bump(uv,lampL,.028)+bump(uv,lampR,.022);
  float halo = bump(uv,lampL,.17)+bump(uv,lampR,.13);
  vec2 q=(uv-lampL)*vec2(img.x/img.y,1.), w=(uv-lampR)*vec2(img.x/img.y,1.);
  float streak = exp(-abs(q.y)*150.)*exp(-abs(q.x)*4.5)+.7*exp(-abs(w.y)*150.)*exp(-abs(w.x)*5.);
  c += flash*(a*vec3(1.4)+halo*vec3(.42,.46,.56)+streak*vec3(.55,.62,.8));
  gl_FragColor = vec4(c,1.);
}`;

const SCENES = {
  wide: { focal: [0.78, 0.6], L: [0.638, 0.718], R: [0.898, 0.696], textEdge: 0.42 },
  tall: { focal: [0.5, 0.6], L: [0.345, 0.715], R: [0.846, 0.703], textEdge: -1 },
};
const load = src => new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = src; });
const tall = matchMedia("(max-aspect-ratio: 1/1)");
const fx = { flash: 0, lamp: 0, lampTo: 0, x: 0, y: 0, tx: 0, ty: 0 };

async function startScene() {
  let gl;
  try {
    gl = canvas.getContext("webgl", { alpha: false, antialias: false });
    if (!gl) throw new Error("WebGL unavailable");
    const prog = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, "attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}"], [gl.FRAGMENT_SHADER, FRAG]]) {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src); gl.compileShader(sh); gl.attachShader(prog, sh);
    }
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error("Shader failed to link");
    gl.useProgram(prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const corner = gl.getAttribLocation(prog, "p");
    gl.enableVertexAttribArray(corner);
    gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
    const u = n => gl.getUniformLocation(prog, n);
    const loc = Object.fromEntries(["dusk", "night", "view", "img", "focal", "mouse", "lampL", "lampR", "t", "flash", "lamp", "textEdge"].map(n => [n, u(n)]));
    let size = [1, 1], ready = false, request = 0;

    const useScene = async () => {
      const name = tall.matches ? "tall" : "wide", sc = SCENES[name], mine = ++request;
      const pics = await Promise.all([load(`assets/dusk-${name}.jpg`), load(`assets/night-${name}.jpg`)]);
      if (mine !== request) return;             // the window changed shape while loading
      pics.forEach((pic, i) => {
        gl.activeTexture(gl.TEXTURE0 + i);
        gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, pic);
        for (const [k, v] of [[gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE], [gl.TEXTURE_MIN_FILTER, gl.LINEAR]])
          gl.texParameteri(gl.TEXTURE_2D, k, v);
      });
      size = [pics[0].width, pics[0].height];
      gl.uniform1i(loc.dusk, 0); gl.uniform1i(loc.night, 1);
      gl.uniform2fv(loc.img, size); gl.uniform2fv(loc.focal, sc.focal);
      gl.uniform2fv(loc.lampL, sc.L); gl.uniform2fv(loc.lampR, sc.R);
      gl.uniform1f(loc.textEdge, sc.textEdge);
      ready = true;
      resize();
    };

    let queued = false;
    const paint = () => {
      queued = false;
      const dx = fx.tx - fx.x, dy = fx.ty - fx.y, dl = fx.lampTo - fx.lamp;
      fx.x += dx * 0.16; fx.y += dy * 0.16; fx.lamp += dl * 0.1;
      const dpr = canvas.width / canvas.clientWidth;
      gl.uniform2f(loc.view, canvas.width, canvas.height);
      gl.uniform2f(loc.mouse, fx.x * dpr, fx.y * dpr);
      gl.uniform1f(loc.t, time); gl.uniform1f(loc.flash, fx.flash); gl.uniform1f(loc.lamp, fx.lamp);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      canvas.classList.add("on");
      if (Math.abs(dx) + Math.abs(dy) > 0.5 || Math.abs(dl) > 0.01) draw();
    };
    draw = () => { if (ready && !queued) { queued = true; requestAnimationFrame(paint); } };
    const resize = () => {
      const dpr = Math.min(devicePixelRatio || 1, 2);
      canvas.width = Math.round(canvas.clientWidth * dpr);
      canvas.height = Math.round(canvas.clientHeight * dpr);
      gl.viewport(0, 0, canvas.width, canvas.height);
      draw();
    };
    canvas.addEventListener("webglcontextlost", () => { ready = false; canvas.remove(); fallback(); });
    await useScene();
    new ResizeObserver(resize).observe(canvas);
    tall.addEventListener("change", useScene);
  } catch (err) {
    console.info("Using the simple crossfade:", err.message);
    canvas.remove();
    fallback();
  }
}

function fallback() {
  const pic = document.createElement("img");
  pic.className = "nightimg"; pic.alt = "";
  const pick = () => { pic.src = `assets/night-${tall.matches ? "tall" : "wide"}.jpg`; };
  pick(); tall.addEventListener("change", pick);
  $("#scene").append(pic);
  $("#flash").style.visibility = "hidden";   // the headlights need WebGL
  draw = () => { pic.style.opacity = time; };
  draw();
}

const hero = $(".hero");
hero.addEventListener("pointermove", e => {
  if (e.pointerType === "touch") return;
  const b = hero.getBoundingClientRect();
  fx.tx = e.clientX - b.left; fx.ty = e.clientY - b.top;
  if (!fx.lampTo && fx.lamp < 0.02) { fx.x = fx.tx; fx.y = fx.ty; }
  fx.lampTo = 1; draw();
});
hero.addEventListener("pointerleave", () => { fx.lampTo = 0; draw(); });

let flashing = 0;
function flash() {
  cancelAnimationFrame(flashing);
  const start = performance.now();
  // two quick blinks; a single soft swell for reduced motion
  const step = now => {
    const s = (now - start) / 1000;
    fx.flash = calm.matches
      ? Math.sin(clamp(s / 1.4) * Math.PI) * 0.6
      : (s < 0.16 ? 1 : s < 0.34 ? 0.06 : Math.exp(-(s - 0.34) * 3.2));
    if (s > 2) fx.flash = 0; else flashing = requestAnimationFrame(step);
    draw();
  };
  flashing = requestAnimationFrame(step);
}
$("#flash").addEventListener("click", flash);
$("#scene").addEventListener("click", flash);

startScene().then(() => {
  // nudge the sun once so people see that it moves
  setTimeout(() => {
    if (!touched && !calm.matches && scrollY < 80) glideTo(0.36, 1100, () => { if (!touched) glideTo(0, 1100); });
  }, 900);
});

new IntersectionObserver(([e]) => $(".nav").classList.toggle("solid", !e.isIntersecting), { rootMargin: "-64px 0px 0px" }).observe(hero);

/* ---------- Greeting ---------- */
$$(".langs button").forEach((b, _, all) => b.addEventListener("click", () => {
  all.forEach(o => o.setAttribute("aria-pressed", o === b));
  const h = $("#hello");
  h.textContent = b.dataset.say; h.lang = b.dataset.lang;
}));

/* ---------- Bug hunt ---------- */
const BUGS = [
  {
    lang: "JavaScript", goal: "The game should end when you run out of lives. It never does.",
    code: ["let lives = 3;", "", "function hit() {", "  lives = lives - 1;", "  if (lives = 0) {", "    gameOver();", "  }", "}"],
    bug: 4, fix: "  if (lives === 0) {",
    why: "One = puts 0 into lives instead of checking it. 0 counts as false, so gameOver never runs.",
  },
  {
    lang: "Python", goal: "The average should be 8.33. It prints 2.33.",
    code: ["scores = [8, 10, 7]", "total = 0", "", "for s in scores:", "    total = s", "", "print(round(total / len(scores), 2))"],
    bug: 4, fix: "    total += s",
    why: "Each trip through the loop replaced the total, so only the last score counted. += adds to it.",
  },
  {
    lang: "C#", goal: "This should add up the coins. It crashes.",
    code: ["int[] coins = { 5, 10, 25 };", "int sum = 0;", "", "for (int i = 0; i <= coins.Length; i++)", "{", "    sum += coins[i];", "}", "", "Console.WriteLine(sum);"],
    bug: 3, fix: "for (int i = 0; i < coins.Length; i++)",
    why: "Three coins live at 0, 1 and 2. With <= the loop asks for number 3, which isn’t there.",
  },
];
const tabs = $(".tabs"), codeEl = $("#code"), verdict = $("#verdict");
BUGS.forEach((b, i) => {
  const t = document.createElement("button");
  t.type = "button"; t.textContent = b.lang;
  t.addEventListener("click", () => showBug(i));
  tabs.append(t);
});

function showBug(i) {
  const b = BUGS[i];
  [...tabs.children].forEach((t, j) => t.setAttribute("aria-pressed", i === j));
  $("#goal").textContent = b.goal;
  verdict.replaceChildren();
  codeEl.replaceChildren(...b.code.map((line, n) => {
    const li = document.createElement("li"), btn = document.createElement("button");
    btn.type = "button"; btn.textContent = line; btn.disabled = !line;
    if (!line) btn.setAttribute("aria-hidden", "true");
    btn.addEventListener("click", () => guess(i, n, btn));
    li.append(btn);
    return li;
  }));
}

function guess(i, n, btn) {
  const b = BUGS[i], say = document.createElement("p");
  if (n !== b.bug) {
    btn.classList.add("miss");
    say.className = "no";
    say.textContent = `Line ${n + 1} is fine. Keep looking.`;
    return verdict.replaceChildren(say);
  }
  btn.textContent = b.fix; btn.classList.add("fixed");
  $$("button", codeEl).forEach(x => { x.disabled = true; x.classList.remove("miss"); });
  tabs.children[i].classList.add("done");
  const got = document.createElement("b");
  got.textContent = "Fixed. ";
  say.append(got, b.why);
  verdict.replaceChildren(say);
  const left = BUGS.findIndex((_, j) => !tabs.children[j].classList.contains("done"));
  const next = document.createElement("button");
  next.type = "button";
  next.textContent = left < 0 ? "All three fixed. Start over" : `Next: ${BUGS[left].lang}`;
  next.addEventListener("click", () => {
    if (left < 0) [...tabs.children].forEach(t => t.classList.remove("done"));
    showBug(Math.max(left, 0));
    $("button", codeEl).focus({ preventScroll: true });
  });
  verdict.append(next);
}
showBug(0);

/* ---------- $1M math ---------- */
const usd = n => "$" + Math.round(n).toLocaleString("en-US");
const GOAL = 1e6;
function sums() {
  const m = +$("#monthly").value, y = +$("#years").value, r = +$("#rate").value;
  const i = r / 1200, months = y * 12;
  const factor = i ? ((1 + i) ** months - 1) / i : months;
  const total = m * factor, need = GOAL / factor;
  $("#monthly-v").textContent = usd(m);
  $("#years-v").textContent = y;
  $("#rate-v").textContent = r + "%";
  $("#total").textContent = usd(total);
  $("#gap").textContent = total >= GOAL
    ? `That clears it. ${usd(Math.ceil(need))} a month would be just enough.`
    : `${usd(GOAL - total)} short. Getting there in ${y} ${y === 1 ? "year" : "years"} takes ${usd(Math.ceil(need))} a month.`;
}
$$(".knobs input").forEach(k => k.addEventListener("input", sums));
sums();

/* ---------- Contact: GitHub Pages has no server, so hand the message to the visitor's email app ---------- */
$("#contactForm").addEventListener("submit", e => {
  e.preventDefault();
  const f = new FormData(e.target), to = ["bryantphanvong", "gmail.com"].join("@");
  location.href = `mailto:${to}?subject=${encodeURIComponent("Hello from " + f.get("name"))}&body=${encodeURIComponent(f.get("message") + "\n\n" + f.get("name"))}`;
  $("#form-note").textContent = `If nothing opened, write to ${to}.`;
});
