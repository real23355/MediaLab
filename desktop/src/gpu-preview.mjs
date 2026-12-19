// One reusable off-screen WebGL2 renderer for both targets. The on-screen
// canvas remains 2D (zoom, overlays and export are independent of the GPU).
// No readPixels: the inspector always reads the original CPU samples.
const vertex = `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const fragment = `#version 300 es
precision highp float;
precision highp int;
uniform highp usampler2D samples;
uniform ivec2 size;
uniform int outputHeight;
uniform int format; // RAW=-1, otherwise index in formats
uniform int mode;   // RGB=0, Y/gray=1, U=2, V=3
uniform int redParity;
uniform vec2 rawDisplay;
uniform vec2 krKb;
uniform bool fullRange;
uniform bool legacy601;
out vec4 color;

float raw(ivec2 p) {
  return float(texelFetch(samples,clamp(p,ivec2(0),size-1),0).r);
}
vec3 bayer(ivec2 p) {
  float center = raw(p);
  if (mode == 1) return vec3(center);
  ivec2 dx = ivec2(1,0), dy = ivec2(0,1);
  float h = (raw(p-dx)+raw(p+dx)) * 0.5;
  float v = (raw(p-dy)+raw(p+dy)) * 0.5;
  int parity = ((p.y & 1)*2 + (p.x & 1)) ^ redParity;
  if (parity == 1) return vec3(h,center,v);
  if (parity == 2) return vec3(v,center,h);
  float d = (raw(p-dx-dy)+raw(p+dx-dy)+raw(p-dx+dy)+raw(p+dx+dy))*0.25;
  return parity == 0 ? vec3(center,(h+v)*0.5,d) : vec3(d,(h+v)*0.5,center);
}

// YUV is uploaded as one byte texture with rows of source luma width.
// Addressing in bytes preserves planar offsets and interleaved UV order.
int valueAt(int i) {
  return int(texelFetch(samples,ivec2(i % size.x,i / size.x),0).r);
}
ivec3 yuv(ivec2 p) {
  if (mode >= 2 && format != 6) p *= ivec2(2,format < 4 ? 2 : 1);
  int i = p.y * size.x + p.x;
  if (format == 6) return ivec3(valueAt(i),128,128);
  if (format >= 4) {
    int base = (i & ~1) * 2;
    int yOffset = format == 4 ? 0 : 1;
    return ivec3(valueAt(2*i+yOffset),valueAt(base+1-yOffset),valueAt(base+3-yOffset));
  }
  int plane = size.x * size.y;
  int c = (p.y/2) * (size.x/2) + p.x/2;
  int first = plane + (format < 2 ? c : c*2);
  int second = first + (format < 2 ? plane/4 : 1);
  ivec3 result = ivec3(valueAt(i),valueAt(first),valueAt(second));
  return (format & 1) == 0 ? result : result.xzy;
}
vec3 displayYuv(ivec3 s) {
  if (mode != 0) return vec3(float(s[mode-1]));
  int u = s.y - 128, v = s.z - 128;
  if (legacy601) {
    int c = 298*(s.x-16) + 128;
    return vec3(ivec3(c+409*v,c-100*u-208*v,c+516*u) >> 8);
  }
  float y = fullRange ? float(s.x) : float(s.x-16)*255.0/219.0;
  vec2 chroma = vec2(u,v) * (fullRange ? 1.0 : 255.0/224.0);
  vec2 rb = 2.0 * (1.0 - krKb) * chroma.yx;
  return vec3(y+rb.x, y-dot(rb,krKb)/(1.0-krKb.x-krKb.y), y+rb.y);
}
void main() {
  ivec2 p = ivec2(int(gl_FragCoord.x),outputHeight-1-int(gl_FragCoord.y));
  vec3 rgb;
  if (format == -1) rgb = (bayer(p)-rawDisplay.x)*rawDisplay.y;
  else rgb = displayYuv(yuv(p));
  color = vec4(clamp(floor(rgb+0.5),0.0,255.0)/255.0,1.0);
}`;

const formats = ["I420", "YV12", "NV12", "NV21", "YUY2", "UYVY", "GRAY8"];
let renderer;
let unavailable = false;

function createRenderer() {
  const surface = document.createElement("canvas");
  const gl = surface.getContext("webgl2", {
    alpha: false, depth: false, stencil: false, antialias: false, failIfMajorPerformanceCaveat: true
  });
  if (!gl) throw Error("WebGL2 unavailable");
  const program = gl.createProgram();
  for (const [kind, text] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
    const shader = gl.createShader(kind);
    gl.shaderSource(shader, text);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);
  gl.disable(gl.DITHER);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  const locations = {};
  for (const name of ["size", "outputHeight", "format", "mode", "redParity", "rawDisplay", "krKb", "legacy601", "fullRange"]) {
    locations[name] = gl.getUniformLocation(program, name);
  }
  return {surface, gl, locations, max: gl.getParameter(gl.MAX_TEXTURE_SIZE)};
}

export function releaseGpuPreview() {
  if (!renderer) return;
  const {gl, surface, texture} = renderer;
  if (texture) gl.deleteTexture(texture);
  renderer.texture = renderer.source = null;
  surface.width = surface.height = 1;
}

// Small images are already cheap on the worker. Decline invalid layouts,
// oversized textures, driver failures and context loss without losing preview.
export function renderGpuPreview(canvas, task) {
  const {config, mode} = task;
  const {width, height} = config;
  if (unavailable || width * height < 512 * 512) return false;
  const raw = task.action === "render-raw";
  const format = raw ? -1 : formats.indexOf(config.format);
  if (!raw && (format < 0 || (format < 6 && width % 2) || (format < 4 && height % 2))) return false;
  const length = raw ? width * height : config.frameBytes;
  const offset = raw || task.frame == null ? 0 : (config.dataOffset || 0) + task.frame * length;
  const source = raw ? task.values : task.bytes;
  const rows = length / width;
  if (!source || source.length < offset + length || !Number.isInteger(rows)) return false;
  const component = mode === "u" || mode === "v";
  const w = component && format !== 6 ? width / 2 : width;
  const h = component && format < 4 ? height / 2 : height;
  try {
    const r = renderer ??= createRenderer();
    const {surface, gl, locations: u, max} = r;
    if (width > max || rows > max || gl.isContextLost()) return false;
    if (surface.width !== w) surface.width = w;
    if (surface.height !== h) surface.height = h;
    if (gl.drawingBufferWidth !== w || gl.drawingBufferHeight !== h) return false;
    const shape = width + ":" + rows + ":" + raw;
    if (!r.texture || r.shape !== shape) {
      if (r.texture) gl.deleteTexture(r.texture);
      r.texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, r.texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texStorage2D(gl.TEXTURE_2D, 1, raw ? gl.R16UI : gl.R8UI, width, rows);
      r.shape = shape;
      r.source = null;
    }
    // Keep only the latest upload. Gain, Bayer, matrix and component changes
    // can reuse the GPU texture without uploading buffers a second time.
    if (r.source !== source || r.offset !== offset) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, rows, gl.RED_INTEGER,
        raw ? gl.UNSIGNED_SHORT : gl.UNSIGNED_BYTE, source.subarray(offset, offset + length));
      r.source = source;
      r.offset = offset;
    }
    gl.viewport(0, 0, w, h);
    gl.uniform2i(u.size, width, height);
    gl.uniform1i(u.outputHeight, h);
    gl.uniform1i(u.format, format);
    gl.uniform1i(u.mode, mode === "rgb" ? 0 : mode === "u" ? 2 : mode === "v" ? 3 : 1);
    if (raw) {
      const low = (task.autoStretch ? task.levels.low : 0) + task.blackLevel;
      const high = task.autoStretch ? task.levels.high : 2 ** config.bitDepth - 1;
      gl.uniform2f(u.rawDisplay, low, 255 * task.gain / Math.max(1, high - low));
      gl.uniform1i(u.redParity, config.bayer.indexOf("R"));
    } else {
      const matrix = config.colorMatrix || "bt601";
      const full = config.colorRange === "full";
      gl.uniform1i(u.fullRange, +full);
      gl.uniform1i(u.legacy601, +(matrix === "bt601" && !full));
      gl.uniform2f(u.krKb, ...(matrix === "bt709" ? [.2126, .0722] : matrix === "bt2020" ? [.2627, .0593] : [.299, .114]));
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (gl.getError() !== gl.NO_ERROR || gl.isContextLost()) throw Error("WebGL2 preview failed");
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    canvas.getContext("2d", {alpha: false}).drawImage(surface, 0, 0);
    return true;
  } catch {
    unavailable = true;
    releaseGpuPreview();
    return false;
  }
}
