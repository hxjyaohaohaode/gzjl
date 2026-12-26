// The page on screen IS the texture used during the fold. No second card.
let turning = null,
  paperPath;
function primePaper() {
  return (paperPath ??= fetch("media/folds.bin")
    .then((r) => (r.ok ? r.arrayBuffer() : null))
    .catch(() => null));
}
function paintLetter(scene) {
  const canvas = scene.querySelector(".wholePage"),
    d = data;
  const w = view.clientWidth,
    h = view.clientHeight;
  const ratio = Math.min(2.5, Math.max(2, devicePixelRatio), 3840 / Math.max(w, h));
  canvas.width = Math.round(w * ratio);
  canvas.height = Math.round(h * ratio);
  canvas.style.width = w / fit + "px";
  canvas.style.height = h / fit + "px";
  // Keep the title, theme, lines, ink seal, flower and each metric independent.
  // The flat texture exists solely for the instant the reader crumples the sheet.
  const sheet = canvas.getContext("2d", { alpha: false }),
    parts = [];
  const scale = ratio * fit;
  function draw() {
    if (!scene.isConnected || d !== data || turning) return;
    let index = 0;
    sheet.resetTransform();
    const grad = sheet.createLinearGradient(0, 0, canvas.width * 0.75, canvas.height);
    grad.addColorStop(0, "#fffcf2");
    grad.addColorStop(0.58, "#fff0cd");
    grad.addColorStop(1, "#ffc586");
    sheet.fillStyle = grad;
    sheet.fillRect(0, 0, canvas.width, canvas.height);
    const width = wide ? 1120 : 408,
      height = wide ? 600 : 680;
    const dx = canvas.width / 2 - (width * scale) / 2,
      dy = canvas.height / 2 - (height * scale) / 2;
    function part(role, x, y, w, h, paint) {
      let layer = parts[index++];
      if (!layer) {
        layer = document.createElement("canvas");
        layer.className = "paperPart";
        layer.dataset.paperPart = role;
        parts.push(layer);
        scene.append(layer);
      }
      layer.width = Math.ceil(w * scale);
      layer.height = Math.ceil(h * scale);
      Object.assign(layer.style, {
        left: x + "px",
        top: y + "px",
        width: layer.width / scale + "px",
        height: layer.height / scale + "px",
      });
      const g = layer.getContext("2d");
      g.setTransform(scale, 0, 0, scale, -x * scale, -y * scale);
      paint(g);
      sheet.drawImage(layer, dx + x * scale, dy + y * scale);
    }
    const ink = "#182957",
      blue = "#1046cd",
      red = "#e5471c";
    const write = (
      word,
      x,
      y,
      font,
      limit,
      fill = ink,
      align = wide ? "left" : "center",
      role = "body",
    ) => {
      const size = parseFloat(font.match(/[\d.]+(?=px)/)[0]);
      part(
        role,
        x - (align === "center" ? limit / 2 : 0) - 10,
        y - 1.12 * size - 3,
        limit + 20,
        size * 1.55 + 6,
        (c) => {
          c.font = font;
          c.textAlign = align;
          c.fillStyle = fill;
          c.fillText(word, x, y, limit);
        },
      );
    };
    function rule(x, y, to, color = "#af825968", stroke = 1) {
      part("line", x, y - 3, to - x, 6, (c) => {
        c.strokeStyle = color;
        c.lineWidth = stroke;
        c.beginPath();
        c.moveTo(x, y);
        c.lineTo(to, y);
        c.stroke();
      });
    }
    function drawProp(id, x, y, width, angle) {
      const img = refs[id].querySelector("img");
      const span = width * 1.34;
      part("flower", x - span / 2, y - span / 2, span, span, (c) => {
        if (!img.naturalWidth) return;
        const ht = (width * img.naturalHeight) / img.naturalWidth;
        c.translate(x, y);
        c.rotate(angle);
        c.drawImage(img, -width / 2, -ht / 2, width, ht);
      });
    }
    const left = wide ? 49 : 204,
      limit = wide ? 590 : 350;
    const theme = d.motif[0],
      name = d.org ? (d.memberCount > 1 ? d.memberCount + " 位伙伴" : "团队") : d.name;
    write(
      name + "的 " + d.year,
      left,
      wide ? 116 : 69,
      "700 " + (wide ? 29 : 21) + "px NS",
      limit,
      ink,
      undefined,
      "tag",
    );
    write(theme, left, wide ? 273 : 173, (wide ? 145 : 91) + "px Qing", limit, blue, undefined, "heading");
    const focus = d.gain?.name || d.project?.name || d.workType || d.subject;
    const label = focus
      ? "「" + Array.from(focus).slice(0, 19).join("") + (Array.from(focus).length > 19 ? "…" : "") + "」"
      : dateText(d.first) + " — " + dateText(d.last);
    write(
      label,
      left,
      wide ? 350 : 486,
      "600 " + (wide ? 34 : 21) + "px NS",
      limit,
      ink,
      undefined,
      "answer",
    );
    const start = wide ? 50 : 31,
      line = wide ? 408 : 520,
      len = wide ? 570 : 346;
    rule(start, line, start + len, ink, 1.5);
    const cols = [
      [d.days + " 天", "有记录的日子"],
      [d.count + " 条", "工作记录"],
      [humanTime(d.total), d.org ? "团队工时" : "投入的时间"],
    ];
    const units = [0, 0.33, 0.64, 1];
    for (let i = 0; i < 3; i++) {
      const [number, tag] = cols[i],
        space = (units[i + 1] - units[i]) * len;
      const x = start + units[i] * len + space / 2;
      write(
        number,
        x,
        line + (wide ? 64 : 50),
        "700 " + (wide ? 36 : 24) + "px NS",
        space - 12,
        ink,
        "center",
        "number",
      );
      write(
        tag,
        x,
        line + (wide ? 104 : 81),
        "500 " + (wide ? 20 : 15) + "px NS",
        space - 10,
        "#685647",
        "center",
      );
    }
    rule(start, line + (wide ? 132 : 105), start + len);
    const X = wide ? 1025 : 321,
      Y = wide ? 117 : 239,
      R = wide ? 57 : 41;
    part("check", X - R - 4, Y - R - 4, R * 2 + 8, R * 2 + 8, (c) => {
      c.translate(X, Y);
      c.rotate(0.23);
      c.lineWidth = 2.4;
      c.strokeStyle = c.fillStyle = red;
      for (const r of [R, R - 6]) {
        c.beginPath();
        c.arc(0, 0, r, 0, Math.PI * 2);
        c.stroke();
      }
      c.textAlign = "center";
      c.font = (wide ? 43 : 29) + "px Run";
      c.fillText(String(d.year), 0, wide ? 15 : 10, R * 1.65);
      c.font = "700 " + (wide ? 20 : 12) + "px NS";
      c.fillText("时 序", 0, -R * 0.31, R * 1.4);
      c.font = "600 " + R * 0.22 + "px NS";
      c.fillText("年 度", 0, R * 0.65, R);
    });
    drawProp("lily", wide ? 820 : 172, wide ? 305 : 321, wide ? 365 : 232, -0.15);
  }
  draw();
  Promise.all([document.fonts.ready, loadPicture("lily"), primePaper()]).then(() => {
    draw();
    if (reduced) return;
    const prepare = () => {
      if (!scene.isConnected || active !== 9 || turning || !foldSurface) return;
      const [cw, ch] = textureSize();
      if (foldSurface.mount(canvas, cw, ch)) canvas.uploaded = true;
    };
    if (window.requestIdleCallback) requestIdleCallback(prepare, { timeout: 550 });
    else setTimeout(prepare, 250);
  });
}

// UV coordinates from the flat rest pose. Preserve the viewport aspect ratio on
// lift, then bring the long dimension inward as the physical mesh crumples.
function paperRenderer(texture, output, buffer) {
  if (!buffer) return null;
  const a = new Int16Array(buffer),
    N = a[0],
    M = a[1],
    frames = a[2];
  if (N < 3 || M < 3 || frames < 2 || a.length !== 3 + M + 3 * N * frames) return null;
  const idx = a.subarray(3, 3 + M),
    poses = a.subarray(3 + M),
    xyz = new Float32Array(N * 3);
  const w = output.width,
    h = output.height,
    min = Math.min(w, h),
    faces = [];
  const ctx = output.getContext("2d");
  for (let k = 0; k < M; k += 3) {
    const i = idx[k] * 3,
      j = idx[k + 1] * 3,
      l = idx[k + 2] * 3;
    const u = (poses[i] / 32000 + 0.5) * texture.width,
      v = (poses[i + 1] / 40000 + 0.5) * texture.height;
    const du = ((poses[j] - poses[i]) * texture.width) / 32000,
      dv = ((poses[j + 1] - poses[i + 1]) * texture.height) / 40000;
    const eu = ((poses[l] - poses[i]) * texture.width) / 32000,
      ev = ((poses[l + 1] - poses[i + 1]) * texture.height) / 40000,
      det = du * ev - dv * eu;
    if (!det) continue;
    const x0 = Math.max(0, Math.floor(u + Math.min(0, du, eu)) - 3),
      y0 = Math.max(0, Math.floor(v + Math.min(0, dv, ev)) - 3);
    const dw = Math.ceil(u + Math.max(0, du, eu)) - x0 + 3,
      dh = Math.ceil(v + Math.max(0, dv, ev)) - y0 + 3;
    faces.push({
      i,
      j,
      l,
      u,
      v,
      ax: ev / det,
      ay: -eu / det,
      bx: -dv / det,
      by: du / det,
      x0,
      y0,
      dw,
      dh,
      z: 0,
    });
  }
  return (t) => {
    const at = t * (frames - 1),
      left = Math.floor(at) * 3 * N,
      right = Math.min(left + N * 3, poses.length - N * 3),
      part = at % 1;
    const get = (i) => mix(poses[left + i], poses[right + i], part) / 32000;
    const cs = Math.cos(0.83 * t * t),
      sn = Math.sin(0.83 * t * t),
      f = smooth(0.07, 0.95, t);
    ctx.clearRect(0, 0, w, h);
    for (let i = 0; i < xyz.length; i += 3) {
      const x = get(i),
        y = get(i + 1),
        z = get(i + 2);
      xyz[i] = w / 2 + (cs * x + sn * z) * mix(w, min, f);
      xyz[i + 1] = h / 2 + y * mix(h / 1.25, min, f);
      xyz[i + 2] = (cs * z - sn * x) * min;
    }
    for (const tri of faces) tri.z = xyz[tri.i + 2] + xyz[tri.j + 2] + xyz[tri.l + 2];
    faces.sort((a, b) => a.z - b.z);
    for (const { i, j, l, u, v, ax, ay, bx, by, x0, y0, dw, dh } of faces) {
      const x = xyz[i],
        y = xyz[i + 1],
        dx = xyz[j] - x,
        dy = xyz[j + 1] - y,
        dz = xyz[j + 2] - xyz[i + 2];
      const ex = xyz[l] - x,
        ey = xyz[l + 1] - y,
        ez = xyz[l + 2] - xyz[i + 2];
      const nx = dy * ez - dz * ey,
        ny = dz * ex - dx * ez,
        nz = dx * ey - dy * ex;
      if (Math.abs(nz) < 0.05) continue;
      const shade = clamp(1 - Math.abs(nz - 0.36 * nx - 0.44 * ny) / Math.hypot(nx, ny, nz), 0, 0.85);
      const A = dx * ax + ex * bx,
        B = dy * ax + ey * bx,
        C = dx * ay + ex * by,
        D = dy * ay + ey * by;
      const mx = x + (dx + ex) / 3,
        my = y + (dy + ey) / 3;
      const path = (id, first = false) => {
        const px = xyz[id] - mx,
          py = xyz[id + 1] - my,
          m = 1 + 1.55 / Math.max(1, Math.hypot(px, py));
        if (first) ctx.moveTo(mx + px * m, my + py * m);
        else ctx.lineTo(mx + px * m, my + py * m);
      };
      ctx.save();
      ctx.beginPath();
      path(i, true);
      path(j);
      path(l);
      ctx.closePath();
      ctx.clip();
      if (A * D - B * C > 0) {
        ctx.setTransform(A, B, C, D, x - u * A - v * C, y - u * B - v * D);
        ctx.drawImage(texture, x0, y0, dw, dh, x0, y0, dw, dh);
        ctx.resetTransform();
      } else {
        ctx.fillStyle = "#fff0d4";
        ctx.fill();
      }
      if (shade > 0.008) {
        ctx.globalAlpha = shade * 0.59;
        ctx.fillStyle = "#382948";
        ctx.fill();
      }
      ctx.restore();
    }
  };
}
// Upload the precomputed mesh once. Each frame samples two neighbouring
// poses and shades the triangles in a single depth-tested draw call.
function makeFoldSurface(buffer) {
  if (
    !buffer ||
    !window.WebGL2RenderingContext ||
    (/Win/.test(navigator.platform) &&
      /AppleWebKit/.test(navigator.userAgent) &&
      !/Chrome|Chromium/.test(navigator.userAgent))
  )
    return;
  const a = new Int16Array(buffer),
    count = a[0],
    n = a[1],
    last = a[2] - 1;
  if (!count || n < 3 || last < 1 || a.length !== 3 + n + count * 3 * (last + 1)) return;
  const image = document.createElement("canvas"),
    gl = image.getContext("webgl2", {
      alpha: true,
      antialias: false,
      depth: true,
      preserveDrawingBuffer: true,
      stencil: false,
    });
  if (!gl) return;
  const program = gl.createProgram();
  const compile = (type, body) => {
    const block = gl.createShader(type);
    gl.shaderSource(block, body);
    gl.compileShader(block);
    gl.attachShader(program, block);
    gl.deleteShader(block);
  };
  compile(
    gl.VERTEX_SHADER,
    `#version 300 es
 layout(location=0) in vec3 rest;
 layout(location=1) in vec3 start;
 layout(location=2) in vec3 end;
 uniform vec4 frame;
 out vec2 uv;
 out vec3 position;
 void main(){
  vec3 point=mix(start,end,frame.x)/32000.;
  float a=.83*frame.y*frame.y;
  point.xz=mat2(cos(a),-sin(a),sin(a),cos(a))*point.xz;
  position=point;
  uv=rest.xy/vec2(32000.,40000.)+.5;
  gl_Position=vec4(2.*point.x*frame.z,-2.*point.y*frame.w,-point.z,1.);
 }`,
  );
  compile(
    gl.FRAGMENT_SHADER,
    `#version 300 es
 precision highp float;
 in vec2 uv;
 in vec3 position;
 uniform sampler2D page;
 out vec4 color;
 void main(){
   vec3 normal=normalize(cross(dFdx(position),dFdy(position)));
   float shade=clamp(1.-abs(dot(normal,vec3(-.36,-.44,1.))),0.,.85);
   vec3 c=gl_FrontFacing?texture(page,uv).rgb:vec3(1.,.94,.83);
   color=vec4(mix(c,vec3(.22,.16,.28),.57*shade),1.);
 }`,
  );
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return;
  gl.useProgram(program);
  gl.frontFace(gl.CW);
  const frame = gl.getUniformLocation(program, "frame");
  const array = gl.createBuffer(),
    index = gl.createBuffer(),
    ink = gl.createTexture();
  gl.bindBuffer(gl.ARRAY_BUFFER, array);
  gl.bufferData(gl.ARRAY_BUFFER, a.subarray(3 + n), gl.STATIC_DRAW);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, index);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, a.subarray(3, 3 + n), gl.STATIC_DRAW);
  for (let i = 0; i < 3; i++) gl.enableVertexAttribArray(i);
  gl.vertexAttribPointer(0, 3, gl.SHORT, false, 6, 0);
  gl.bindTexture(gl.TEXTURE_2D, ink);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  for (const v of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T])
    gl.texParameteri(gl.TEXTURE_2D, v, gl.CLAMP_TO_EDGE);
  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LEQUAL);
  function draw(t) {
    const w = image.width,
      h = image.height,
      m = Math.min(w, h),
      k = last * t,
      i = Math.floor(k);
    gl.vertexAttribPointer(1, 3, gl.SHORT, false, 6, i * count * 6);
    gl.vertexAttribPointer(2, 3, gl.SHORT, false, 6, Math.min(last, i + 1) * count * 6);
    const q = smooth(0.07, 0.95, t);
    gl.uniform4f(frame, k - i, t, mix(1, m / w, q), mix(0.8, m / h, q));
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.drawElements(gl.TRIANGLES, n, gl.UNSIGNED_SHORT, 0);
  }
  function mount(canvas, w, h) {
    if (gl.isContextLost()) return false;
    image.width = w;
    image.height = h;
    gl.viewport(0, 0, w, h);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    gl.generateMipmap(gl.TEXTURE_2D);
    draw(0);
    return !gl.isContextLost();
  }
  return { image, draw, mount };
}
let foldSurface;
function warmMesh() {
  if (foldSurface !== undefined || reduced) return;
  foldSurface = null;
  primePaper()
    .then((buffer) => {
      if (buffer && !closed) foldSurface = makeFoldSurface(buffer) || null;
    })
    .catch(() => {
      foldSurface = null;
    });
}

function textureSize() {
  const q = Math.min(2, Math.max(1, devicePixelRatio), 1920 / Math.max(innerWidth, innerHeight));
  return [Math.round(innerWidth * q), Math.round(innerHeight * q)];
}
function rewindPaper() {
  if (!turning) return;
  turning.anim?.cancel();
  turning.layer.remove();
  turning = null;
  tracks.inert = false;
  view.classList.remove("turning", "unsealed");
}
async function turnYear() {
  const texture = tracks.lastElementChild?.querySelector(".wholePage");
  if (!texture) return artStep(10);
  const layer = document.createElement("div");
  const token = (turning = { layer });
  layer.className = "farewell";
  layer.setAttribute("aria-hidden", "true");
  const w = innerWidth,
    h = innerHeight,
    [cw, ch] = textureSize();
  const buffer = await Promise.race([
    primePaper(),
    new Promise((resolve) => setTimeout(resolve, 140, null)),
  ]);
  if (token !== turning) return;
  let draw, image;
  const surface = foldSurface;
  if (surface && (texture.uploaded || surface.mount(texture, cw, ch))) {
    ({ draw, image } = surface);
  } else {
    image = document.createElement("canvas");
    image.width = cw;
    image.height = ch;
    image.getContext("2d").drawImage(texture, 0, 0, image.width, image.height);
    draw = paperRenderer(texture, image, buffer);
  }
  texture.parentElement.flight?.cancel();
  layer.append(image);
  view.append(layer);
  view.classList.add("turning");
  tracks.inert = true;
  let last = -1;
  const clock = { ms: 0 };
  token.anim = anime.animate(clock, {
    ms: 1840,
    duration: 1190,
    ease: "linear",
    onUpdate: () => {
      const time = clock.ms,
        lift = smooth(0, 333, time),
        fold = smooth(270, 1210, time),
        fly = clamp((time - 1170) / 670);
      if (draw && fold > 0 && fold > last) {
        draw(fold);
        last = fold;
      }
      if (time >= 856 && !token.revealed) {
        token.revealed = true;
        artStep(10, false, true);
        view.classList.add("unsealed");
      }
      layer.dataset.phase = fly ? "throw" : fold ? "fold" : "lift";
      const scale = (1 - 0.084 * lift) * (1 - 0.31 * fly) * (draw ? 1 : 1 - 0.87 * fold);
      const y = h * (1.18 * fly * fly - 1.8 * fly + 0.048 * fold);
      image.style.transform = `translate3d(${w * (0.76 * fly - 0.032 * fold)}px,${y}px,0) rotate(${-2 * lift + 13 * fold + 274 * fly}deg) scale(${scale})`;
    },
    onComplete: () => {
      if (turning !== token) return;
      rewindPaper();
      if (!token.revealed) artStep(10);
      if (pendingEdition) refresh(pendingEdition);
    },
  });
}
