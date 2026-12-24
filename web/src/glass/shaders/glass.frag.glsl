// DATA2X Liquid Glass Demo — honest material shader.
//
// Texture source: a generated 1920×1200 ambient environment PNG that is ALSO
// the CSS page background. It does not sample arbitrary DOM content and does
// not pretend to. Ordinary DOM (text, icons, buttons) stays above the canvas.
//
// Optics:
//   1. rounded-rect SDF defines panel geometry and coverage;
//   2. SDF gradient = local edge normal → UV offset (lens-like bend near rim);
//   3. Fresnel term + thin inner bezel line + subtle outer shade light the rim;
//      a broad, soft directional specular follows the pointer;
//   4. restrained RGB dispersion in Full only (three env samples);
//      Lite uses one env sample, no dispersion, a smaller bend and softer spec;
//   5. a very light neutral pearl tint, no green/champagne cast;
//   6. alpha stays clear in the face (~0.58) and denser at the rim (~0.84).

precision highp float;

uniform sampler2D u_env;
uniform vec2  u_resolution;   // drawing-buffer pixels
uniform float u_dpr;          // device pixels per CSS pixel
uniform vec4  u_rect;         // CSS px: x, y (top), width, height
uniform float u_radius;       // CSS px
uniform float u_lite;         // 1.0 = Lite: no dispersion, softer spec
uniform float u_dense;        // 0..1 extra opacity for the narrow-screen drawer
uniform vec2  u_envScale;     // screen fraction (top-left origin) → env UV
uniform vec2  u_envOffset;
uniform vec2  u_pointer;      // -1..1 smoothed pointer light, (0,0) when reduced motion

float sdRoundBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

vec2 sdGradient(vec2 p, vec2 b, float r) {
  float e = 0.85;
  return vec2(
    sdRoundBox(p + vec2(e, 0.0), b, r) - sdRoundBox(p - vec2(e, 0.0), b, r),
    sdRoundBox(p + vec2(0.0, e), b, r) - sdRoundBox(p - vec2(0.0, e), b, r)
  );
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec3 sampleEnvironment(vec2 topOriginUv) {
  // Image was uploaded with UNPACK_FLIP_Y_WEBGL=true: top-origin fraction needs
  // a vertical flip for WebGL texture coordinates.
  vec2 uv = vec2(topOriginUv.x, 1.0 - topOriginUv.y);
  return texture2D(u_env, clamp(uv, vec2(0.001), vec2(0.999))).rgb;
}

void main() {
  vec2 viewCss = u_resolution / u_dpr;
  vec2 screenCss = vec2(gl_FragCoord.x, u_resolution.y - gl_FragCoord.y) / u_dpr;
  vec2 local = screenCss - u_rect.xy;
  vec2 halfSize = u_rect.zw * 0.5;
  vec2 q = local - halfSize;

  float dist = sdRoundBox(q, halfSize, u_radius);
  if (dist > 1.25) discard;

  float coverage = 1.0 - smoothstep(-0.8, 0.95, dist);
  vec2 grad = sdGradient(q, halfSize, u_radius);
  vec2 n2 = normalize(grad + vec2(1e-5));

  // Wider curvature band than the first pass: refraction is readable on a
  // 252px rail without turning the face into a lens.
  float edgeWidth = clamp(u_radius * 1.30, 30.0, 64.0);
  float rim = 1.0 - smoothstep(0.0, edgeWidth, -dist);
  float rimSoft = rim * rim * (3.0 - 2.0 * rim);

  // Screen-space mapping matches CSS `background-size: cover` + center for the
  // same environment image. Interior offset is zero; only the rim bends.
  vec2 screenUv = screenCss / viewCss;
  vec2 baseTopUv = screenUv * u_envScale + u_envOffset;

  vec2 cssToEnv = vec2(u_envScale.x / viewCss.x, u_envScale.y / viewCss.y);
  float bendPx = mix(16.0, 8.5, u_lite) * rim + mix(2.0, 1.0, u_lite) * rimSoft;
  vec2 offsetUv = n2 * bendPx * cssToEnv;

  // A low-frequency internal ripple keeps the panel feeling like a curved
  // material rather than a plain blurred rectangle. Full only; sub-pixel.
  vec2 localNorm = q / max(halfSize, vec2(1.0));
  float ripple = sin(localNorm.x * 2.6 + localNorm.y * 1.9) * 0.55;
  offsetUv += vec2(-localNorm.y, localNorm.x) * ripple * ((1.0 - u_lite) * 0.9 * rim * cssToEnv);

  float dispersion = (1.0 - u_lite) * 0.032;
  vec3 refracted;
  if (u_lite > 0.5) {
    // Lite: one real env sample with UV displacement; no RGB split.
    refracted = sampleEnvironment(baseTopUv + offsetUv);
  } else {
    // Full: three real env samples for restrained dispersion at the rim.
    refracted.r = sampleEnvironment(baseTopUv + offsetUv * (1.0 + dispersion)).r;
    refracted.g = sampleEnvironment(baseTopUv + offsetUv).g;
    refracted.b = sampleEnvironment(baseTopUv + offsetUv * (1.0 - dispersion)).b;
  }

  // Pearl tint: light, neutral, keeps the underlying cool/warm light readable.
  vec3 luminance = vec3(dot(refracted, vec3(0.299, 0.587, 0.114)));
  vec3 softened = mix(refracted, luminance, mix(0.06, 0.10, u_lite));
  vec3 pearl = vec3(0.994, 0.995, 0.991);
  vec3 color = mix(softened, pearl, mix(0.20, 0.24, u_lite));

  // Bezel / thickness: thin outer shade + a crisp inner highlight line, plus
  // only a very quiet top bevel (the old 0.22 veil read milky).
  float localY = local.y;
  float localX = local.x;
  float topBevel = (1.0 - smoothstep(0.0, 6.0 + u_radius * 0.25, localY)) * mix(0.13, 0.08, u_lite);
  float lowerQuiet = smoothstep(u_rect.w * 0.64, u_rect.w * 0.98, localY) * 0.055;
  float edgeDistance = max(0.0, -dist);
  float outerShade = 1.0 - smoothstep(0.0, 5.0, edgeDistance);
  float innerLine = exp(-pow((edgeDistance - 3.0) / 1.15, 2.0)) * (1.0 - smoothstep(9.0, 24.0, edgeDistance));
  color *= 1.0 - outerShade * 0.055;
  color += vec3(1.0, 0.998, 0.992) * topBevel;
  color *= 1.0 - lowerQuiet;

  // Fresnel + thin bezel highlight: edges catch light, the face stays quiet.
  float fresnel = pow(rim, 2.6);
  color = mix(color, vec3(1.0, 0.998, 0.992), fresnel * mix(0.28, 0.14, u_lite));
  color += vec3(1.0, 0.998, 0.992) * innerLine * mix(0.30, 0.08, u_lite);

  // Broad directional specular: top-left by default, follows pointer gently.
  vec3 normalView = normalize(vec3(n2.x * rim * 0.95, -n2.y * rim * 0.95, 0.74));
  vec3 lightDir = normalize(vec3(-0.46 + u_pointer.x * 0.34, 0.58 - u_pointer.y * 0.28, 0.82));
  vec3 halfVec = normalize(lightDir + vec3(0.0, 0.0, 1.0));
  float ndh = max(dot(normalView, halfVec), 0.0);
  float spec = pow(ndh, mix(42.0, 24.0, u_lite));
  color += vec3(1.0, 0.997, 0.986) * spec * mix(0.50, 0.22, u_lite);
  color += vec3(0.982, 0.992, 0.985) * pow(ndh, 5.0) * 0.025;

  // Side edge sheen (wide, restrained) and fine static grain.
  float sideRim = pow(abs(n2.x), 3.0) * rim * 0.045;
  color += vec3(1.0, 0.998, 0.990) * sideRim;
  float grain = (hash12(gl_FragCoord.xy + localX * 0.07) - 0.5) * 0.013;
  color += grain;

  // Translucent output: the face is clear (background ribbon remains readable),
  // the rim reads denser. Canvas is premultipliedAlpha:true with
  // blendFuncSeparate(SRC_ALPHA, ONE_MINUS_SRC_ALPHA, ONE, ONE_MINUS_SRC_ALPHA).
  float alpha = mix(mix(0.58, 0.62, u_lite), 0.84, rim);
  alpha = clamp(alpha + topBevel * 0.16 + fresnel * 0.035 + innerLine * mix(0.06, 0.02, u_lite), 0.0, 0.93);
  // Narrow-screen navigation becomes a drawer that sits above dense page
  // content. Keep it WebGL-rendered but denser so underlying text cannot ghost
  // through labels; the same uniform is 0 for the desktop rail.
  if (u_dense > 0.0001) {
    color = mix(color, vec3(0.971, 0.975, 0.974), min(1.0, u_dense * 1.15));
    // Drawer over dense page content: an opaque WebGL-painted shell prevents
    // any ghosting of labels underneath; coverage still antialiases its edge.
    alpha = 1.0;
  }

  gl_FragColor = vec4(clamp(color, 0.0, 1.0), alpha * coverage);
}
