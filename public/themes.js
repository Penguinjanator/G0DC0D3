'use strict';

(function initG0DThemes() {
  const THEMES = [
    {
      id: 'minimal',
      name: 'Obsidian',
      short: 'Obsidian',
      emoji: '',
      base: 'dark',
      animated: false,
      badge: 'Default',
      desc: 'Ultra-clean matte monochrome dark studio UI.'
    },
    {
      id: 'nocturne',
      name: 'Vino',
      short: 'Vino',
      emoji: '',
      base: 'dark',
      animated: false,
      badge: 'Signature',
      desc: 'Deep garnet-espresso wine ground with Cabernet crimson accents and dark aubergine undertones.'
    },
    {
      id: 'obsidian',
      name: 'Absinthe',
      short: 'Absinthe',
      emoji: '',
      base: 'dark',
      animated: false,
      badge: 'Classic',
      desc: 'Dark botanical sage-mint and twilight violet on charcoal.'
    },
    {
      id: 'light',
      name: 'Bone',
      short: 'Bone',
      emoji: '',
      base: 'light',
      animated: false,
      badge: 'Daylight',
      desc: 'Crisp warm bone paper & ink daylight workspace.'
    },
    {
      id: 'volcano',
      name: 'Caldera',
      short: 'Caldera',
      emoji: '',
      base: 'dark',
      animated: true,
      badge: 'Live',
      desc: 'Mount Vesuvius caldera, flowing magma fissures & volcanic ash.'
    },
    {
      id: 'psychedelic',
      name: 'Acid',
      short: 'Acid',
      emoji: '',
      base: 'dark',
      animated: true,
      badge: 'Live',
      desc: 'Domain-warped liquid oil projector, chromatic melt droplets & sacred geometry.'
    },
    {
      id: 'hacker',
      name: 'Phosphor',
      short: 'Phosphor',
      emoji: '',
      base: 'dark',
      animated: true,
      badge: 'Live',
      desc: 'Matrix katakana/hex rain, monospace & green phosphor CRT scanlines.'
    },
    {
      id: 'synthwave',
      name: 'Vapor',
      short: 'Vapor',
      emoji: '',
      base: 'dark',
      animated: true,
      badge: 'Live',
      desc: 'Scrolling 3D neon laser grid & retrowave sunset.'
    },
    {
      id: 'ancient',
      name: 'Pantheon',
      short: 'Pantheon',
      emoji: '',
      base: 'light',
      animated: true,
      badge: 'Live',
      desc: 'Carrara marble colonnade, gold leaf, Pompeian crimson & oculus sunbeams.'
    },
    {
      id: 'celestial',
      name: 'Nebula',
      short: 'Nebula',
      emoji: '',
      base: 'dark',
      animated: true,
      badge: 'Live',
      desc: 'Deep-space nebula, twinkling constellations, golden astrolabe rings & meteors.'
    },
    {
      id: 'mosaic',
      name: 'Vintage',
      short: 'Vintage',
      emoji: '',
      base: 'light',
      animated: false,
      badge: 'Retro',
      desc: '1993–1995 classic OS battleship gray, 3D pixel bevels, royal navy bars & early-web blue.'
    },
    {
      id: 'contrast',
      name: 'High Contrast',
      short: 'Contrast',
      emoji: '',
      base: 'dark',
      animated: false,
      badge: 'Dark',
      desc: 'Bright text, clear borders and a mint focus ring on black.'
    }
  ];

  const byId = new Map(THEMES.map(t => [t.id, t]));
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let motionPaused = (() => {
    try { return JSON.parse(localStorage.getItem('g0dc0d3.qol.v1') || '{}')?.pauseBackdrop === true; } catch { return false; }
  })();
  let activeId = 'minimal';
  let rafId = null;
  let canvas = null;
  let ctx = null;
  let engine = null;
  let width = 0;
  let height = 0;
  let dpr = 1;

  function ensureCanvas() {
    if (!canvas) {
      canvas = document.getElementById('theme-canvas');
      if (!canvas) {
        canvas = document.createElement('canvas');
        canvas.id = 'theme-canvas';
        canvas.setAttribute('aria-hidden', 'true');
        document.body.prepend(canvas);
      }
      ctx = canvas.getContext('2d', { alpha: false });
    }
    if (!document.getElementById('theme-overlay')) {
      const ov = document.createElement('div');
      ov.id = 'theme-overlay';
      ov.setAttribute('aria-hidden', 'true');
      canvas.after(ov);
    }
    resizeCanvas();
  }

  function resizeCanvas() {
    if (!canvas) return;
    dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    width = Math.max(320, window.innerWidth);
    height = Math.max(240, window.innerHeight);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (engine?.resize) engine.resize(width, height);
    if (engine && rafId === null) engine.step(0.25, 1.2);
  }

  /* ── 2. Acid Engine (ENTHEA-inspired): Klüver form constants, Turing flux, thin-film iridescence & sacred geometry ── */
  function createPsychedelicEngine() {
    const pw = 240;
    const ph = 148;
    const off = document.createElement('canvas');
    off.width = pw;
    off.height = ph;
    const octx = off.getContext('2d');
    const img = octx.createImageData(pw, ph);
    const data = img.data;

    // Precompute normalized coords + polar/log-polar maps for 60fps Klüver form constants
    const total = pw * ph;
    const mapX = new Float32Array(total);
    const mapY = new Float32Array(total);
    const mapLogR = new Float32Array(total);
    const mapTheta = new Float32Array(total);
    const mapR = new Float32Array(total);
    let p = 0;
    for (let y = 0; y < ph; y++) {
      const yw = (y / ph - 0.5) * 2.05;
      for (let x = 0; x < pw; x++) {
        const xw = (x / pw - 0.54) * 3.1;
        const r = Math.hypot(xw, yw);
        mapX[p] = xw;
        mapY[p] = yw;
        mapR[p] = r;
        mapLogR[p] = Math.log(r + 0.085);
        mapTheta[p] = Math.atan2(yw, xw);
        p++;
      }
    }

    // Floating chromatic energy orbs (ENTHEA plasma nodes)
    const nodes = Array.from({ length: 12 }, (_, i) => ({
      angle: (i / 12) * Math.PI * 2,
      radius: 0.18 + (i % 3) * 0.14,
      speed: (i % 2 === 0 ? 1 : -1) * (0.12 + (i % 4) * 0.04),
      hueOff: i * 31,
      phase: i * 0.85
    }));

    return {
      resize() {},
      step(dt, t) {
        const tt = t * 0.46;
        const pulse = 0.5 + 0.5 * Math.sin(t * 0.9);
        let idx = 0;

        for (let i = 0; i < total; i++) {
          const xw = mapX[i];
          const yw = mapY[i];
          const lr = mapLogR[i];
          const th = mapTheta[i];

          // 1. Klüver log-polar spiral tunnel + 6-fold kaleidoscope harmonic
          const spiral = Math.sin(lr * 5.2 - tt * 1.35 + Math.cos(th * 3.0 + tt * 0.45) * 1.15);
          const lattice = Math.cos(th * 6.0 + lr * 3.4 - tt * 0.72) * Math.sin(lr * 4.2 + tt * 0.58);

          // 2. Domain-warped reaction-diffusion / Turing flux standing waves
          const qx = Math.sin(xw * 1.9 + tt * 0.62) + Math.cos(yw * 2.2 - tt * 0.54);
          const qy = Math.cos(xw * 1.7 - tt * 0.48) + Math.sin(yw * 2.0 + tt * 0.58);
          const wx = xw + 0.44 * qx;
          const wy = yw + 0.44 * qy;
          const turing = Math.sin(wx * 3.8 + Math.cos(wy * 3.6 - tt * 0.8)) * Math.cos(wy * 3.4 - Math.sin(wx * 3.2 + tt * 0.65));

          const field = spiral * 0.44 + lattice * 0.34 + turing * 0.54;
          // Crisp thin-film iridescent ridge contours (ENTHEA oil-prism interference)
          const ridge = 1.0 - Math.abs(Math.sin(field * 2.35));
          const contour = ridge * ridge * ridge;
          const phase = field * 1.75 + lr * 0.85 + tt * 0.38;

          // Spectral dispersion cosine palette over deep velvet ultraviolet ground
          const lum = 0.24 + 0.76 * (0.45 + 0.55 * Math.sin(field * 1.6 + pulse * 0.6));
          const cR = (0.50 + 0.50 * Math.cos(phase + 0.15)) * lum;
          const cG = (0.44 + 0.52 * Math.cos(phase + 2.15)) * lum;
          const cB = (0.58 + 0.42 * Math.cos(phase + 4.10)) * lum;

          data[idx++] = Math.min(255, Math.round(8 + cR * 138 + contour * 82));
          data[idx++] = Math.min(255, Math.round(4 + cG * 102 + contour * 68));
          data[idx++] = Math.min(255, Math.round(18 + cB * 168 + contour * 92));
          data[idx++] = 255;
        }
        octx.putImageData(img, 0, 0);
        ctx.imageSmoothingEnabled = true;
        ctx.drawImage(off, 0, 0, width, height);

        const cx = width * 0.54;
        const cy = height * 0.49;
        const baseR = Math.min(width, height) * 0.34;

        ctx.save();
        ctx.translate(cx, cy);
        ctx.globalCompositeOperation = 'screen';

        // 3. ENTHEA-inspired Flower-of-Life interlocking sacred geometry (7 + 12 harmonic rings)
        const breathe = 1 + 0.035 * Math.sin(t * 0.95);
        const flowerR = baseR * 0.34 * breathe;
        ctx.save();
        ctx.rotate(t * 0.045);
        const drawRing = (rx, ry, rad, hue, alpha, lw) => {
          ctx.strokeStyle = `hsla(${hue}, 96%, 68%, ${alpha})`;
          ctx.lineWidth = lw;
          ctx.beginPath();
          ctx.arc(rx, ry, rad, 0, Math.PI * 2);
          ctx.stroke();
        };
        drawRing(0, 0, flowerR, (t * 32) % 360, 0.24, 1.3);
        for (let k = 0; k < 6; k++) {
          const a = (k / 6) * Math.PI * 2;
          const hue = (t * 32 + k * 42) % 360;
          drawRing(Math.cos(a) * flowerR, Math.sin(a) * flowerR, flowerR, hue, 0.19, 1.15);
          drawRing(Math.cos(a + Math.PI / 6) * flowerR * 1.732, Math.sin(a + Math.PI / 6) * flowerR * 1.732, flowerR, (hue + 90) % 360, 0.11, 0.95);
        }
        ctx.restore();

        // 4. Counter-rotating hyperbolic Metatron / Sri-Yantra harmonic star polygons + chromatic dispersion
        for (let layer = 0; layer < 2; layer++) {
          ctx.save();
          ctx.rotate(t * (layer === 0 ? -0.065 : 0.04) + layer * 0.26);
          const pts = layer === 0 ? 6 : 12;
          const rad = baseR * (layer === 0 ? 0.88 : 1.18) * (1 + 0.025 * Math.sin(t * 1.1 + layer));
          const hue = (t * 42 + layer * 145) % 360;
          for (const [dx, dy, hShift, a] of [[0, 0, 0, 0.22], [1.6, -1.0, 140, 0.11], [-1.6, 1.0, -110, 0.11]]) {
            ctx.strokeStyle = `hsla(${(hue + hShift + 360) % 360}, 100%, 70%, ${a})`;
            ctx.lineWidth = layer === 0 ? 1.35 : 0.95;
            ctx.beginPath();
            for (let i = 0; i <= pts; i++) {
              const ang = (i / pts) * Math.PI * 2;
              const px = Math.cos(ang) * rad + dx;
              const py = Math.sin(ang) * rad + dy;
              if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
            }
            // Internal star chords (Metatron resonance)
            if (layer === 0) {
              for (let i = 0; i < pts; i++) {
                const a1 = (i / pts) * Math.PI * 2;
                const a2 = ((i + 2) / pts) * Math.PI * 2;
                ctx.moveTo(Math.cos(a1) * rad + dx, Math.sin(a1) * rad + dy);
                ctx.lineTo(Math.cos(a2) * rad + dx, Math.sin(a2) * rad + dy);
              }
            }
            ctx.stroke();
          }
          ctx.restore();
        }

        // 5. Orbiting luminous spectral nodes
        for (const n of nodes) {
          const ang = n.angle + t * n.speed;
          const dist = Math.min(width, height) * n.radius * (1 + 0.08 * Math.sin(t * 1.2 + n.phase));
          const nx = Math.cos(ang) * dist;
          const ny = Math.sin(ang) * dist;
          const hue = (t * 48 + n.hueOff) % 360;
          const nr = 14 + 8 * Math.sin(t * 1.6 + n.phase);
          const g = ctx.createRadialGradient(nx, ny, 0.5, nx, ny, nr);
          g.addColorStop(0, `hsla(${hue}, 100%, 82%, 0.42)`);
          g.addColorStop(0.45, `hsla(${(hue + 55) % 360}, 98%, 62%, 0.16)`);
          g.addColorStop(1, 'rgba(0,0,0,0)');
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(nx, ny, nr, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();

        // Velvet dark center vignette so code & chat text stay razor-crisp
        const vig = ctx.createRadialGradient(cx, cy, Math.min(width, height) * 0.10, cx, cy, Math.max(width, height) * 0.68);
        vig.addColorStop(0, 'rgba(9, 4, 20, 0.44)');
        vig.addColorStop(0.54, 'rgba(9, 4, 20, 0.14)');
        vig.addColorStop(1, 'rgba(5, 2, 14, 0.42)');
        ctx.fillStyle = vig;
        ctx.fillRect(0, 0, width, height);
      }
    };
  }

  /* ── 3. Ultra Hacker Engine: 2-depth parallax Matrix katakana/hex rain + CRT vignette ── */
  function createHackerEngine() {
    const glyphs = 'アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヲン0123456789ABCDEFG0DM0D3$#><';
    const fontSize = 15;
    const farSize = 10;
    let cols = 0;
    let drops = [];
    let speeds = [];
    let farCols = 0;
    let farDrops = [];
    let farSpeeds = [];

    function setup() {
      cols = Math.max(12, Math.ceil(width / fontSize));
      drops = Array.from({ length: cols }, () => Math.random() * (height / fontSize));
      speeds = Array.from({ length: cols }, () => 7.5 + Math.random() * 14);
      farCols = Math.max(18, Math.ceil(width / (farSize * 1.4)));
      farDrops = Array.from({ length: farCols }, () => Math.random() * (height / farSize));
      farSpeeds = Array.from({ length: farCols }, () => 3.5 + Math.random() * 5.5);
      ctx.fillStyle = '#020904';
      ctx.fillRect(0, 0, width, height);
    }
    setup();

    return {
      resize: setup,
      step(dt) {
        ctx.fillStyle = 'rgba(2, 9, 4, 0.14)';
        ctx.fillRect(0, 0, width, height);

        // Distant micro-glyph parallax layer
        ctx.font = `500 ${farSize}px SFMono-Regular, Menlo, Consolas, monospace`;
        for (let i = 0; i < farCols; i++) {
          const prevRow = Math.floor(farDrops[i]);
          farDrops[i] += farSpeeds[i] * dt;
          const curRow = Math.floor(farDrops[i]);
          if (curRow !== prevRow || dt > 0.2) {
            const x = i * farSize * 1.4;
            const y = curRow * farSize;
            const ch = glyphs[Math.floor(Math.random() * glyphs.length)];
            ctx.fillStyle = 'rgba(0, 175, 92, 0.34)';
            ctx.fillText(ch, x, y);
          }
          if (farDrops[i] * farSize > height + 20 && Math.random() > 0.96) {
            farDrops[i] = -Math.random() * 10;
          }
        }

        // Crisp foreground phosphor streams
        ctx.font = `600 ${fontSize}px SFMono-Regular, Menlo, Consolas, monospace`;
        for (let i = 0; i < cols; i++) {
          const prevRow = Math.floor(drops[i]);
          drops[i] += speeds[i] * dt;
          const curRow = Math.floor(drops[i]);
          if (curRow !== prevRow || dt > 0.2) {
            const x = i * fontSize;
            const y = curRow * fontSize;
            const ch = glyphs[Math.floor(Math.random() * glyphs.length)];
            // Bright phosphor head
            ctx.fillStyle = '#d9ffe9';
            ctx.fillText(ch, x, y);
            // Glowing emerald trail right behind
            if (curRow > 0) {
              const ch2 = glyphs[Math.floor(Math.random() * glyphs.length)];
              ctx.fillStyle = '#00e676';
              ctx.fillText(ch2, x, (curRow - 1) * fontSize);
            }
          }
          if (drops[i] * fontSize > height + 30 && Math.random() > 0.96) {
            drops[i] = -Math.random() * 8;
          }
        }

        // Subtle CRT radial focus vignette keeping center UI crystal-clear
        const vig = ctx.createRadialGradient(width * 0.54, height * 0.48, Math.min(width, height) * 0.14, width * 0.54, height * 0.48, Math.max(width, height) * 0.72);
        vig.addColorStop(0, 'rgba(2, 10, 5, 0.08)');
        vig.addColorStop(0.65, 'rgba(2, 9, 4, 0.02)');
        vig.addColorStop(1, 'rgba(1, 5, 2, 0.22)');
        ctx.fillStyle = vig;
        ctx.fillRect(0, 0, width, height);
      }
    };
  }

  /* ── 4. Synthwave '84 Engine: 3D neon laser grid + Outrun sun + stars ── */
  function createSynthwaveEngine() {
    let stars = [];
    function initStars() {
      stars = Array.from({ length: 75 }, () => ({
        x: Math.random() * width,
        y: Math.random() * height * 0.56,
        r: 0.7 + Math.random() * 1.5,
        p: Math.random() * Math.PI * 2
      }));
    }
    initStars();

    return {
      resize: initStars,
      step(_dt, t) {
        const horizon = height * 0.58;
        const sky = ctx.createLinearGradient(0, 0, 0, horizon);
        sky.addColorStop(0, '#070312');
        sky.addColorStop(0.55, '#190838');
        sky.addColorStop(1, '#4c1054');
        ctx.fillStyle = sky;
        ctx.fillRect(0, 0, width, horizon);

        // Twinkling stars
        for (const s of stars) {
          const a = 0.3 + 0.65 * Math.abs(Math.sin(t * 1.6 + s.p));
          ctx.fillStyle = `rgba(224, 242, 254, ${a.toFixed(2)})`;
          ctx.beginPath();
          ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
          ctx.fill();
        }

        // Atmospheric Outrun sun corona (positioned high enough to crown clearly above the composer!)
        const sunX = width * 0.60;
        const sunR = Math.min(width, height) * 0.17;
        const sunY = horizon - sunR * 1.18;
        const sunHalo = ctx.createRadialGradient(sunX, sunY, sunR * 0.35, sunX, sunY, sunR * 2.5);
        sunHalo.addColorStop(0, 'rgba(251, 113, 133, 0.38)');
        sunHalo.addColorStop(0.5, 'rgba(192, 38, 211, 0.16)');
        sunHalo.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = sunHalo;
        ctx.fillRect(0, 0, width, horizon);

        ctx.save();
        ctx.beginPath();
        ctx.arc(sunX, sunY, sunR, 0, Math.PI * 2);
        ctx.clip();
        const sunGrad = ctx.createLinearGradient(sunX, sunY - sunR, sunX, sunY + sunR);
        sunGrad.addColorStop(0, '#fef08a');
        sunGrad.addColorStop(0.42, '#fb7185');
        sunGrad.addColorStop(1, '#c026d3');
        ctx.fillStyle = sunGrad;
        ctx.fillRect(sunX - sunR, sunY - sunR, sunR * 2, sunR * 2);
        ctx.fillStyle = '#24093d';
        for (let i = 0; i < 6; i++) {
          const cutY = sunY + sunR * (0.04 + i * 0.15) + ((t * 10) % 12) * 0.35;
          ctx.fillRect(sunX - sunR, cutY, sunR * 2, 1.8 + i * 1.35);
        }
        ctx.restore();

        // Far violet ridge + foreground neon wireframe mountain range
        ctx.fillStyle = 'rgba(30, 8, 56, 0.72)';
        ctx.beginPath();
        ctx.moveTo(0, horizon);
        const farPeaks = [0.06, 0.22, 0.36, 0.50, 0.68, 0.82, 0.94, 1.0];
        const farH = [0.14, 0.08, 0.18, 0.09, 0.16, 0.20, 0.10, 0.05];
        for (let i = 0; i < farPeaks.length; i++) ctx.lineTo(width * farPeaks[i], horizon - height * farH[i]);
        ctx.lineTo(width, horizon);
        ctx.closePath();
        ctx.fill();

        ctx.fillStyle = '#100422';
        ctx.strokeStyle = 'rgba(244, 63, 142, 0.82)';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(0, horizon);
        const peaks = [0.08, 0.18, 0.29, 0.42, 0.56, 0.71, 0.84, 0.94, 1.0];
        const heights = [0.1, 0.04, 0.13, 0.05, 0.09, 0.14, 0.06, 0.11, 0.03];
        for (let i = 0; i < peaks.length; i++) {
          ctx.lineTo(width * peaks[i], horizon - height * heights[i]);
        }
        ctx.lineTo(width, horizon);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();

        // Cyan ridge wireframe facets on foreground peaks
        ctx.strokeStyle = 'rgba(34, 211, 238, 0.32)';
        ctx.lineWidth = 1;
        for (let i = 0; i < peaks.length; i += 2) {
          const px = width * peaks[i];
          const py = horizon - height * heights[i];
          ctx.beginPath();
          ctx.moveTo(px, py);
          ctx.lineTo(px + width * 0.035, horizon);
          ctx.stroke();
        }

        // Ground plane + 3D perspective laser grid
        const ground = ctx.createLinearGradient(0, horizon, 0, height);
        ground.addColorStop(0, '#1e0836');
        ground.addColorStop(1, '#070312');
        ctx.fillStyle = ground;
        ctx.fillRect(0, horizon, width, height - horizon);

        ctx.strokeStyle = 'rgba(34, 211, 238, 0.36)';
        ctx.lineWidth = 1.2;
        const vpX = width * 0.56;
        for (let i = -12; i <= 12; i++) {
          ctx.beginPath();
          ctx.moveTo(vpX + i * 24, horizon);
          ctx.lineTo(vpX + i * 190, height);
          ctx.stroke();
        }
        const scroll = (t * 0.55) % 1;
        ctx.strokeStyle = 'rgba(244, 63, 142, 0.45)';
        for (let i = 0; i < 14; i++) {
          const p = (i + scroll) / 14;
          const y = horizon + Math.pow(p, 2.2) * (height - horizon);
          ctx.beginPath();
          ctx.moveTo(0, y);
          ctx.lineTo(width, y);
          ctx.stroke();
        }
        // Horizon glow bar
        ctx.strokeStyle = '#22d3ee';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(0, horizon);
        ctx.lineTo(width, horizon);
        ctx.stroke();
      }
    };
  }

  /* ── 5. Vesuvian Engine: Mount Vesuvius caldera, magma fissures, volcanic ash (+ rare dragon easter egg) ── */
  function createVolcanoEngine() {
    const sparks = [];
    const ash = [];
    let easterDragon = null;
    let nextDragonCooldown = 14 + Math.random() * 10;

    function spawnEasterDragon() {
      const dir = Math.random() < 0.5 ? 1 : -1;
      const scale = 0.58 + Math.random() * 0.34;
      return {
        x: dir === 1 ? -140 * scale : width + 140 * scale,
        y: Math.max(64, height * (0.16 + Math.random() * 0.26)),
        dir,
        scale,
        speed: (62 + Math.random() * 34) * scale,
        phase: Math.random() * Math.PI * 2,
        wingSpeed: 5.2 + Math.random() * 1.6,
        amp: 14 + Math.random() * 16,
      };
    }

    function drawEasterDragon(d, t) {
      const s = d.scale;
      const wing = Math.sin(t * d.wingSpeed + d.phase);
      const headX = d.x;
      const headY = d.y + Math.sin(t * 1.5 + d.phase) * d.amp;
      ctx.save();
      const segs = 11;
      const pts = [];
      for (let i = 0; i < segs; i++) {
        pts.push({
          x: headX - d.dir * i * 10.5 * s,
          y: headY + Math.sin(t * 3.0 + d.phase - i * 0.36) * (4 + i * 0.7) * s,
        });
      }
      const shoulder = pts[2];
      const flap = wing * 34 * s;
      // Back & front silhouette wings backlit by caldera glow
      ctx.fillStyle = 'rgba(20, 8, 9, 0.82)';
      ctx.strokeStyle = 'rgba(255, 146, 56, 0.42)';
      ctx.lineWidth = 1.2 * s;
      ctx.beginPath();
      ctx.moveTo(shoulder.x, shoulder.y);
      ctx.quadraticCurveTo(shoulder.x - d.dir * 20 * s, shoulder.y - 44 * s + flap * 0.75, shoulder.x - d.dir * 52 * s, shoulder.y - 22 * s + flap);
      ctx.quadraticCurveTo(shoulder.x - d.dir * 28 * s, shoulder.y - 4 * s + flap * 0.3, pts[5].x, pts[5].y);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      for (let i = segs - 1; i >= 1; i--) {
        ctx.strokeStyle = 'rgba(22, 9, 10, 0.90)';
        ctx.lineWidth = Math.max(1.8, (11 - i * 0.85)) * s;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(pts[i].x, pts[i].y);
        ctx.lineTo(pts[i - 1].x, pts[i - 1].y);
        ctx.stroke();
      }
      // Subtle amber eye glint
      ctx.fillStyle = 'rgba(255, 198, 92, 0.88)';
      ctx.beginPath();
      ctx.arc(headX + d.dir * 3 * s, headY - 1.5 * s, 1.5 * s, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    function init() {
      sparks.length = 0;
      ash.length = 0;
      for (let i = 0; i < 95; i++) {
        sparks.push({
          x: Math.random() * width,
          y: Math.random() * height,
          vx: (Math.random() - 0.5) * 26,
          vy: -(24 + Math.random() * 68),
          r: 1.1 + Math.random() * 2.6,
          phase: Math.random() * Math.PI * 2
        });
      }
      for (let i = 0; i < 45; i++) {
        ash.push({
          x: Math.random() * width,
          y: Math.random() * height,
          vx: 10 + Math.random() * 18,
          vy: -(8 + Math.random() * 18),
          r: 1.5 + Math.random() * 3.2
        });
      }
    }
    init();

    return {
      resize() { init(); },
      step(dt, t) {
        const bg = ctx.createLinearGradient(0, 0, 0, height);
        bg.addColorStop(0, '#0d0706');
        bg.addColorStop(0.68, '#1b0d09');
        bg.addColorStop(1, '#3a1409');
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, width, height);

        // Pulsing magma caldera glow + backlit Plinian eruption plume
        const pulse = 0.28 + 0.10 * Math.sin(t * 1.8);
        const vx = width * 0.76;
        const craterY = height * 0.62;
        const caldera = ctx.createRadialGradient(vx, craterY, 16, vx, craterY, Math.max(width, height) * 0.56);
        caldera.addColorStop(0, `rgba(255, 178, 66, ${(pulse + 0.12).toFixed(2)})`);
        caldera.addColorStop(0.32, `rgba(255, 92, 36, ${pulse.toFixed(2)})`);
        caldera.addColorStop(0.65, 'rgba(153, 27, 27, 0.14)');
        caldera.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = caldera;
        ctx.fillRect(0, 0, width, height);

        // Rising backlit Plinian pine-tree ash crown above Vesuvius crater
        ctx.save();
        const plumeSway = Math.sin(t * 0.5) * 14;
        const plumeGrad = ctx.createLinearGradient(vx, craterY - height * 0.46, vx, craterY + 12);
        plumeGrad.addColorStop(0, 'rgba(42, 22, 26, 0.26)');
        plumeGrad.addColorStop(0.55, 'rgba(124, 38, 36, 0.36)');
        plumeGrad.addColorStop(1, 'rgba(255, 146, 56, 0.48)');
        ctx.fillStyle = plumeGrad;
        ctx.beginPath();
        ctx.moveTo(vx - 34, craterY + 6);
        ctx.bezierCurveTo(vx - 46, craterY - 88, vx - 150 + plumeSway, craterY - 135, vx - 120 + plumeSway, craterY - 210);
        ctx.bezierCurveTo(vx - 70 + plumeSway, craterY - 280, vx + 80 + plumeSway, craterY - 280, vx + 135 + plumeSway, craterY - 205);
        ctx.bezierCurveTo(vx + 165 + plumeSway, craterY - 132, vx + 48, craterY - 85, vx + 34, craterY + 6);
        ctx.closePath();
        ctx.fill();

        // Occasional crackling volcanic lightning inside the ash plume
        if (Math.sin(t * 2.7) > 0.91) {
          ctx.strokeStyle = 'rgba(255, 244, 196, 0.82)';
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.moveTo(vx - 18 + plumeSway * 0.5, craterY - 195);
          ctx.lineTo(vx - 34 + plumeSway * 0.4, craterY - 142);
          ctx.lineTo(vx - 16 + plumeSway * 0.3, craterY - 135);
          ctx.lineTo(vx - 38 + plumeSway * 0.2, craterY - 86);
          ctx.stroke();
        }
        ctx.restore();

        // Faceted dark basalt Mount Vesuvius silhouette + molten lava fissures
        ctx.save();
        ctx.fillStyle = '#120807';
        ctx.beginPath();
        ctx.moveTo(vx - width * 0.44, height);
        ctx.lineTo(vx - 44, craterY);
        ctx.lineTo(vx + 44, craterY);
        ctx.lineTo(vx + width * 0.34, height);
        ctx.closePath();
        ctx.fill();

        // Rim-lit caldera glow lip
        ctx.strokeStyle = 'rgba(255, 168, 66, 0.85)';
        ctx.lineWidth = 2.6;
        ctx.beginPath();
        ctx.moveTo(vx - 42, craterY + 1);
        ctx.quadraticCurveTo(vx, craterY + 10, vx + 42, craterY + 1);
        ctx.stroke();

        // Glowing lava rivers snaking down the volcano flanks
        const lavaGrad = ctx.createLinearGradient(vx, craterY, vx, height);
        lavaGrad.addColorStop(0, 'rgba(255, 236, 153, 0.92)');
        lavaGrad.addColorStop(0.4, 'rgba(255, 114, 42, 0.72)');
        lavaGrad.addColorStop(1, 'rgba(185, 28, 28, 0.12)');
        ctx.strokeStyle = lavaGrad;
        ctx.lineWidth = 2.4;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(vx - 6, craterY + 4);
        ctx.bezierCurveTo(vx - 24, craterY + 75, vx - 12, craterY + 145, vx - 68, height - 10);
        ctx.stroke();
        ctx.lineWidth = 1.7;
        ctx.beginPath();
        ctx.moveTo(vx + 10, craterY + 5);
        ctx.bezierCurveTo(vx + 32, craterY + 82, vx + 22, craterY + 150, vx + 78, height - 12);
        ctx.stroke();
        ctx.restore();

        // Ash flakes
        ctx.fillStyle = 'rgba(200, 172, 154, 0.16)';
        for (const a of ash) {
          a.x += a.vx * dt;
          a.y += a.vy * dt;
          if (a.y < -10) { a.y = height + 10; a.x = Math.random() * width; }
          if (a.x > width + 10) a.x = -10;
          ctx.beginPath();
          ctx.arc(a.x, a.y, a.r, 0, Math.PI * 2);
          ctx.fill();
        }

        // Rare dragon easter egg gliding across the backlit Vesuvius plume
        if (!easterDragon) {
          nextDragonCooldown -= dt;
          if (nextDragonCooldown <= 0) easterDragon = spawnEasterDragon();
        } else {
          easterDragon.x += easterDragon.dir * easterDragon.speed * dt;
          drawEasterDragon(easterDragon, t);
          if ((easterDragon.dir === 1 && easterDragon.x > width + 200) || (easterDragon.dir === -1 && easterDragon.x < -200)) {
            easterDragon = null;
            nextDragonCooldown = 16 + Math.random() * 14;
          }
        }

        // Magma sparks
        for (const s of sparks) {
          s.x += (s.vx + Math.sin(t * 2.1 + s.phase) * 18) * dt;
          s.y += s.vy * dt;
          if (s.y < -12) {
            s.y = height + 8;
            s.x = Math.random() * width;
          }
          const heat = Math.max(0, Math.min(1, s.y / height));
          const g = Math.round(90 + heat * 145);
          ctx.fillStyle = `rgba(255, ${g}, 42, ${(0.3 + heat * 0.65).toFixed(2)})`;
          ctx.beginPath();
          ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    };
  }

  /* ── 6. Ancient Greco-Roman Engine: Carrara marble atrium, fluted columns, Pantheon sunbeams & gold leaf ── */
  /* ── 6. Pantheon Engine: architectural coffered Roman dome, Carrara marble veining & volumetric oculus sunbeam ── */
  function createAncientEngine() {
    const motes = [];
    let backdropCanvas = null;

    function buildArchitecturalBackdrop() {
      const off = document.createElement('canvas');
      off.width = Math.max(1, Math.round(width));
      off.height = Math.max(1, Math.round(height));
      const g = off.getContext('2d');

      // 1. Warm Carrara marble & Roman travertine base gradient
      const bg = g.createRadialGradient(width * 0.62, height * 0.12, 20, width * 0.52, height * 0.52, Math.max(width, height) * 0.95);
      bg.addColorStop(0, '#faf5ea');
      bg.addColorStop(0.38, '#f1e7d4');
      bg.addColorStop(0.75, '#e3d3b8');
      bg.addColorStop(1, '#d4c09e');
      g.fillStyle = bg;
      g.fillRect(0, 0, width, height);

      // 2. Organic Carrara marble mineral veining (layered translucent silk veins, zero harsh lines)
      g.save();
      for (let v = 0; v < 14; v++) {
        const y0 = (v / 14) * height * 1.15 - height * 0.05;
        const slope = (v % 2 === 0 ? 1 : -1) * (0.06 + (v % 3) * 0.04);
        const freq = 0.0022 + (v % 5) * 0.0008;
        const amp = 18 + (v % 4) * 16;
        const phase = v * 1.37;
        g.strokeStyle = v % 3 === 0 ? 'rgba(136, 114, 86, 0.075)' : v % 3 === 1 ? 'rgba(176, 152, 118, 0.09)' : 'rgba(140, 38, 51, 0.028)';
        g.lineWidth = v % 4 === 0 ? 2.6 : 1.1;
        g.beginPath();
        for (let x = 0; x <= width; x += 20) {
          const y = y0 + x * slope + Math.sin(x * freq + phase) * amp + Math.sin(x * freq * 2.7 - phase * 1.4) * (amp * 0.28);
          if (x === 0) g.moveTo(x, y); else g.lineTo(x, y);
        }
        g.stroke();
      }
      g.restore();

      // 3. Perspective-projected Roman Pantheon Coffered Dome (28 radial bays x 5 stepped rings)
      const ox = width * 0.62;
      const oy = height * 0.09;
      const maxR = Math.hypot(width, height) * 1.02;
      const oculusR = Math.min(width, height) * 0.115;
      const ringRadii = [oculusR, oculusR * 1.65, oculusR * 2.55, oculusR * 3.75, oculusR * 5.25, maxR];
      const bays = 28;
      const squashY = 0.78; // subtle architectural dome foreshortening

      g.save();
      g.translate(ox, oy);
      g.scale(1, squashY);

      for (let rIdx = 0; rIdx < ringRadii.length - 1; rIdx++) {
        const rIn = ringRadii[rIdx];
        const rOut = ringRadii[rIdx + 1];
        const depthFade = Math.max(0.18, 1 - rIdx * 0.14);

        for (let b = 0; b < bays; b++) {
          const a0 = (b / bays) * Math.PI * 2;
          const a1 = ((b + 1) / bays) * Math.PI * 2;
          const padA = 0.016;
          const padR = (rOut - rIn) * 0.09;

          // Outer architectural rib shadow + stepped recessed coffer (3 nested travertine tiers)
          for (let step = 0; step < 3; step++) {
            const insetA = padA * (1 + step * 0.95);
            const insetR = padR * (1 + step * 0.95);
            const sIn = rIn + insetR;
            const sOut = rOut - insetR;
            if (sOut <= sIn + 3) continue;
            const sa0 = a0 + insetA;
            const sa1 = a1 - insetA;
            if (sa1 <= sa0) continue;

            g.beginPath();
            g.arc(0, 0, sOut, sa0, sa1);
            g.arc(0, 0, sIn, sa1, sa0, true);
            g.closePath();

            // Directional shadow from oculus light: deeper coffers hold cool warm-umber shade
            const shadeAlpha = (0.032 + step * 0.022) * depthFade;
            g.fillStyle = `rgba(92, 70, 44, ${shadeAlpha.toFixed(3)})`;
            g.fill();

            g.strokeStyle = step === 0
              ? `rgba(116, 90, 56, ${(0.12 * depthFade).toFixed(3)})`
              : `rgba(255, 248, 232, ${(0.22 * depthFade).toFixed(3)})`;
            g.lineWidth = step === 0 ? 1.15 : 0.8;
            g.stroke();
          }

          // Subtle gilded bronze rosette centered inside each coffer
          const midA = (a0 + a1) * 0.5;
          const midR = (rIn + rOut) * 0.5;
          const rosR = Math.max(1.4, Math.min(5.5, (rOut - rIn) * 0.055));
          g.fillStyle = `rgba(176, 134, 52, ${(0.18 * depthFade).toFixed(3)})`;
          g.beginPath();
          g.arc(Math.cos(midA) * midR, Math.sin(midA) * midR, rosR, 0, Math.PI * 2);
          g.fill();
        }
      }

      // 4. Open Pantheon Oculus + antique bronze compression ring
      const skyGrad = g.createRadialGradient(0, 0, oculusR * 0.1, 0, 0, oculusR);
      skyGrad.addColorStop(0, 'rgba(255, 253, 246, 0.96)');
      skyGrad.addColorStop(0.65, 'rgba(252, 241, 214, 0.82)');
      skyGrad.addColorStop(1, 'rgba(226, 200, 148, 0.55)');
      g.fillStyle = skyGrad;
      g.beginPath();
      g.arc(0, 0, oculusR, 0, Math.PI * 2);
      g.fill();

      g.strokeStyle = 'rgba(148, 108, 42, 0.42)';
      g.lineWidth = 3.2;
      g.beginPath();
      g.arc(0, 0, oculusR, 0, Math.PI * 2);
      g.stroke();

      g.strokeStyle = 'rgba(255, 244, 214, 0.65)';
      g.lineWidth = 1.2;
      g.beginPath();
      g.arc(0, 0, oculusR + 3.5, 0, Math.PI * 2);
      g.stroke();
      g.restore();

      // 5. Soft architectural edge vignette for depth & readability
      const edgeVig = g.createRadialGradient(width * 0.52, height * 0.46, Math.min(width, height) * 0.25, width * 0.52, height * 0.48, Math.max(width, height) * 0.78);
      edgeVig.addColorStop(0, 'rgba(248, 242, 228, 0.22)');
      edgeVig.addColorStop(0.68, 'rgba(248, 242, 228, 0)');
      edgeVig.addColorStop(1, 'rgba(98, 76, 48, 0.14)');
      g.fillStyle = edgeVig;
      g.fillRect(0, 0, width, height);

      backdropCanvas = off;
    }

    function init() {
      motes.length = 0;
      for (let i = 0; i < 72; i++) {
        motes.push({
          x: Math.random() * width,
          y: Math.random() * height,
          vx: 3 + Math.random() * 6,
          vy: -(2 + Math.random() * 5),
          r: 0.7 + Math.random() * 1.6,
          phase: Math.random() * Math.PI * 2
        });
      }
      buildArchitecturalBackdrop();
    }
    init();

    return {
      resize() { init(); },
      step(dt, t) {
        if (backdropCanvas) ctx.drawImage(backdropCanvas, 0, 0, width, height);

        // Volumetric Roman Pantheon oculus sunbeam sweeping gently like a sundial
        const ox = width * 0.62;
        const oy = height * 0.09;
        const oculusR = Math.min(width, height) * 0.115;
        const driftX = Math.sin(t * 0.14) * width * 0.06;
        const endX = width * 0.24 + driftX;
        const endY = height * 1.06;
        const spread = Math.max(150, width * 0.19);

        ctx.save();
        const beamGrad = ctx.createLinearGradient(ox, oy, endX, endY);
        const pulse = 0.88 + 0.12 * Math.sin(t * 0.55);
        beamGrad.addColorStop(0, `rgba(255, 246, 214, ${(0.30 * pulse).toFixed(3)})`);
        beamGrad.addColorStop(0.35, `rgba(255, 232, 174, ${(0.16 * pulse).toFixed(3)})`);
        beamGrad.addColorStop(0.75, `rgba(246, 212, 138, ${(0.07 * pulse).toFixed(3)})`);
        beamGrad.addColorStop(1, 'rgba(246, 212, 138, 0)');
        ctx.fillStyle = beamGrad;
        ctx.beginPath();
        ctx.moveTo(ox - oculusR * 0.85, oy + oculusR * 0.18);
        ctx.lineTo(ox + oculusR * 0.85, oy + oculusR * 0.18);
        ctx.lineTo(endX + spread, endY);
        ctx.lineTo(endX - spread * 0.75, endY);
        ctx.closePath();
        ctx.fill();

        // Secondary crisp inner sunbeam core
        const coreGrad = ctx.createLinearGradient(ox, oy, endX, endY);
        coreGrad.addColorStop(0, `rgba(255, 252, 236, ${(0.24 * pulse).toFixed(3)})`);
        coreGrad.addColorStop(0.55, `rgba(255, 238, 188, ${(0.09 * pulse).toFixed(3)})`);
        coreGrad.addColorStop(1, 'rgba(255, 238, 188, 0)');
        ctx.fillStyle = coreGrad;
        ctx.beginPath();
        ctx.moveTo(ox - oculusR * 0.42, oy + oculusR * 0.22);
        ctx.lineTo(ox + oculusR * 0.42, oy + oculusR * 0.22);
        ctx.lineTo(endX + spread * 0.45, endY);
        ctx.lineTo(endX - spread * 0.35, endY);
        ctx.closePath();
        ctx.fill();
        ctx.restore();

        // Atmospheric dust motes — subtly visible in shade, brilliantly golden inside the sunbeam cone
        for (const m of motes) {
          m.x += (m.vx + Math.sin(t * 0.85 + m.phase) * 4.5) * dt;
          m.y += m.vy * dt;
          if (m.y < -8) { m.y = height + 8; m.x = Math.random() * width; }
          if (m.x > width + 8) m.x = -8;
          const prog = Math.max(0, Math.min(1, (m.y - oy) / Math.max(1, endY - oy)));
          const beamCenterX = ox + (endX - ox) * prog;
          const beamHalfW = oculusR * 0.85 + (spread - oculusR * 0.85) * prog;
          const inBeam = Math.max(0, 1 - Math.abs(m.x - beamCenterX) / Math.max(40, beamHalfW));
          const shimmer = 0.55 + 0.45 * Math.sin(t * 2.1 + m.phase);
          const alpha = (0.08 + inBeam * 0.52) * shimmer;
          ctx.fillStyle = inBeam > 0.25
            ? `rgba(218, 168, 62, ${alpha.toFixed(2)})`
            : `rgba(148, 122, 84, ${alpha.toFixed(2)})`;
          ctx.beginPath();
          ctx.arc(m.x, m.y, m.r * (0.85 + inBeam * 0.45), 0, Math.PI * 2);
          ctx.fill();
        }
      }
    };
  }

  /* ── 7. Astral Observatory Engine: deep-space nebula, golden astrolabe, constellations & meteors ── */
  function createCelestialEngine() {
    const stars = [];
    const constellations = [];
    const meteors = [];
    let meteorTimer = 1.6;

    function init() {
      stars.length = 0;
      constellations.length = 0;
      meteors.length = 0;
      const count = Math.min(220, Math.max(110, Math.round((width * height) / 7200)));
      for (let i = 0; i < count; i++) {
        const tier = Math.random();
        stars.push({
          x: Math.random() * width,
          y: Math.random() * height,
          r: tier > 0.92 ? 1.8 + Math.random() * 1.1 : tier > 0.65 ? 1.0 + Math.random() * 0.7 : 0.55 + Math.random() * 0.5,
          phase: Math.random() * Math.PI * 2,
          speed: 0.8 + Math.random() * 2.2,
          tint: tier > 0.86 ? 'gold' : tier > 0.58 ? 'blue' : 'white'
        });
      }
      // Build 3 subtle star constellations in the upper & outer sky
      const anchors = [
        [[0.18, 0.18], [0.24, 0.24], [0.31, 0.20], [0.36, 0.29], [0.27, 0.34]],
        [[0.68, 0.14], [0.75, 0.20], [0.83, 0.16], [0.88, 0.25], [0.79, 0.28]],
        [[0.74, 0.68], [0.81, 0.74], [0.89, 0.71], [0.84, 0.82]]
      ];
      for (const poly of anchors) {
        constellations.push(poly.map(([px, py]) => ({ x: px * width, y: py * height })));
      }
    }
    init();

    function spawnMeteor() {
      const startX = width * (0.25 + Math.random() * 0.7);
      const startY = height * (0.04 + Math.random() * 0.35);
      const speed = 520 + Math.random() * 340;
      const angle = Math.PI * (0.68 + Math.random() * 0.14);
      meteors.push({
        x: startX,
        y: startY,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        len: 75 + Math.random() * 65,
        life: 0,
        maxLife: 0.65 + Math.random() * 0.45
      });
    }

    function drawAstrolabe(cx, cy, radius, t) {
      ctx.save();
      ctx.translate(cx, cy);

      // Outer celestial ring with fine degree ticks
      ctx.save();
      ctx.rotate(t * 0.03);
      ctx.strokeStyle = 'rgba(240, 201, 117, 0.16)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(0, 0, radius, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = 'rgba(240, 201, 117, 0.11)';
      ctx.lineWidth = 1;
      for (let deg = 0; deg < 360; deg += 10) {
        const rad = (deg * Math.PI) / 180;
        const inner = deg % 30 === 0 ? radius - 12 : radius - 6;
        ctx.beginPath();
        ctx.moveTo(Math.cos(rad) * inner, Math.sin(rad) * inner);
        ctx.lineTo(Math.cos(rad) * radius, Math.sin(rad) * radius);
        ctx.stroke();
      }
      ctx.restore();

      // Inner counter-rotating ecliptic ellipse
      ctx.save();
      ctx.rotate(-t * 0.045 + 0.42);
      ctx.strokeStyle = 'rgba(96, 165, 250, 0.14)';
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.ellipse(0, 0, radius * 0.78, radius * 0.42, 0, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = 'rgba(240, 201, 117, 0.13)';
      ctx.beginPath();
      ctx.arc(0, 0, radius * 0.56, 0, Math.PI * 2);
      ctx.stroke();

      // Cardinal crosshair meridians
      ctx.strokeStyle = 'rgba(147, 197, 253, 0.08)';
      ctx.beginPath();
      ctx.moveTo(-radius * 0.85, 0); ctx.lineTo(radius * 0.85, 0);
      ctx.moveTo(0, -radius * 0.85); ctx.lineTo(0, radius * 0.85);
      ctx.stroke();
      ctx.restore();

      // Glowing astrolabe orbital node
      const orbitA = t * 0.16;
      const ox = Math.cos(orbitA) * radius * 0.78;
      const oy = Math.sin(orbitA) * radius * 0.78;
      ctx.fillStyle = 'rgba(240, 201, 117, 0.65)';
      ctx.beginPath();
      ctx.arc(ox, oy, 2.8, 0, Math.PI * 2);
      ctx.fill();

      ctx.restore();
    }

    return {
      resize() { init(); },
      step(dt, t) {
        // Deep midnight cosmic backdrop
        const bg = ctx.createLinearGradient(0, 0, width * 0.4, height);
        bg.addColorStop(0, '#050814');
        bg.addColorStop(0.55, '#091026');
        bg.addColorStop(1, '#0d1532');
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, width, height);

        // Soft drifting nebula clouds (sapphire, violet, teal-gold)
        const n1x = width * 0.74 + Math.sin(t * 0.12) * 28;
        const n1y = height * 0.34 + Math.cos(t * 0.1) * 18;
        const neb1 = ctx.createRadialGradient(n1x, n1y, 16, n1x, n1y, Math.max(width, height) * 0.42);
        neb1.addColorStop(0, 'rgba(99, 102, 241, 0.22)');
        neb1.addColorStop(0.45, 'rgba(56, 189, 248, 0.10)');
        neb1.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = neb1;
        ctx.fillRect(0, 0, width, height);

        const n2x = width * 0.26 + Math.cos(t * 0.09) * 24;
        const n2y = height * 0.74 + Math.sin(t * 0.11) * 20;
        const neb2 = ctx.createRadialGradient(n2x, n2y, 12, n2x, n2y, Math.max(width, height) * 0.38);
        neb2.addColorStop(0, 'rgba(240, 201, 117, 0.11)');
        neb2.addColorStop(0.42, 'rgba(139, 92, 246, 0.13)');
        neb2.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = neb2;
        ctx.fillRect(0, 0, width, height);

        // Golden Ptolemaic astrolabe rings
        const astroR = Math.min(width, height) * 0.34;
        drawAstrolabe(width * 0.76, height * 0.44, astroR, t);

        // Constellation lines & anchor nodes
        ctx.lineWidth = 0.85;
        for (const pts of constellations) {
          ctx.strokeStyle = 'rgba(147, 197, 253, 0.14)';
          ctx.beginPath();
          pts.forEach((p, idx) => idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y));
          ctx.stroke();
          for (const p of pts) {
            ctx.fillStyle = 'rgba(240, 201, 117, 0.65)';
            ctx.beginPath();
            ctx.arc(p.x, p.y, 2.0, 0, Math.PI * 2);
            ctx.fill();
          }
        }

        // Twinkling multi-tint starfield
        for (const s of stars) {
          const tw = 0.38 + 0.62 * (0.5 + 0.5 * Math.sin(t * s.speed + s.phase));
          ctx.fillStyle = s.tint === 'gold'
            ? `rgba(253, 224, 152, ${tw.toFixed(2)})`
            : s.tint === 'blue'
              ? `rgba(165, 216, 255, ${tw.toFixed(2)})`
              : `rgba(240, 245, 255, ${tw.toFixed(2)})`;
          ctx.beginPath();
          ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
          ctx.fill();
        }

        // Periodic shooting stars / meteors
        meteorTimer -= dt;
        if (meteorTimer <= 0 && meteors.length < 2) {
          spawnMeteor();
          meteorTimer = 3.2 + Math.random() * 4.5;
        }
        for (let i = meteors.length - 1; i >= 0; i--) {
          const m = meteors[i];
          m.life += dt;
          m.x += m.vx * dt;
          m.y += m.vy * dt;
          if (m.life >= m.maxLife) { meteors.splice(i, 1); continue; }
          const fade = Math.sin((m.life / m.maxLife) * Math.PI);
          const mag = Math.hypot(m.vx, m.vy) || 1;
          const tx = m.x - (m.vx / mag) * m.len;
          const ty = m.y - (m.vy / mag) * m.len;
          const grad = ctx.createLinearGradient(m.x, m.y, tx, ty);
          grad.addColorStop(0, `rgba(255, 248, 220, ${(fade * 0.9).toFixed(2)})`);
          grad.addColorStop(0.35, `rgba(147, 197, 253, ${(fade * 0.55).toFixed(2)})`);
          grad.addColorStop(1, 'rgba(96, 165, 250, 0)');
          ctx.strokeStyle = grad;
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.moveTo(m.x, m.y);
          ctx.lineTo(tx, ty);
          ctx.stroke();
        }
      }
    };
  }

  let targetActivity = 0;
  let smoothActivity = 0;

  function startEngine(id) {
    stopEngine();
    const theme = byId.get(id);
    if (!theme || !theme.animated) return;
    ensureCanvas();
    if (id === 'psychedelic') engine = createPsychedelicEngine();
    else if (id === 'hacker') engine = createHackerEngine();
    else if (id === 'synthwave') engine = createSynthwaveEngine();
    else if (id === 'volcano') engine = createVolcanoEngine();
    else if (id === 'ancient') engine = createAncientEngine();
    else if (id === 'celestial') engine = createCelestialEngine();
    if (!engine) return;

    // Always paint an immediate initial frame (even under prefers-reduced-motion or user pause!)
    engine.step(0.25, 1.2);
    document.documentElement.dataset.themeMotion = (reducedMotion.matches || motionPaused) ? 'paused' : 'live';
    if (reducedMotion.matches || motionPaused || document.hidden) return;

    let last = performance.now();
    let simTime = 1.2;
    const loop = now => {
      if (document.hidden) { rafId = null; return; }
      rafId = requestAnimationFrame(loop);
      const dt = Math.min(0.06, Math.max(0.008, (now - last) / 1000));
      // Pace psychedelic & hacker smoothly around ~30fps to stay feather-light on laptops
      if ((id === 'psychedelic' || id === 'hacker') && now - last < 30) return;
      last = now;
      // Smoothly modulate animation tempo with live engine activity (calm at idle, energised while streaming/racing)
      smoothActivity += (targetActivity - smoothActivity) * Math.min(1, dt * 3.5);
      const speed = 1 + smoothActivity * 0.9;
      const stepDt = dt * speed;
      simTime += stepDt;
      engine.step(stepDt, simTime);
    };
    rafId = requestAnimationFrame(loop);
  }

  function stopEngine() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    engine = null;
  }

  function cardMarkup(t) {
    const active = t.id === activeId;
    return `<button type="button" class="theme-card${active ? ' is-active' : ''}" data-select-theme="${t.id}" aria-pressed="${active ? 'true' : 'false'}">
      <div class="theme-swatch theme-swatch-${t.id}">
        <span class="theme-swatch-tag">${t.badge}</span>
      </div>
      <div class="theme-card-meta">
        <span class="theme-card-name">${t.name}</span>
        ${active ? '<span class="theme-card-check" aria-hidden="true">✓</span>' : ''}
      </div>
      <span class="theme-card-desc">${t.desc}</span>
    </button>`;
  }

  function syncThemeUI() {
    const theme = byId.get(activeId) || THEMES[0];
    const label = document.getElementById('theme-label');
    if (label) label.textContent = `Theme · ${theme.short}`;
    const iconDark = document.getElementById('theme-icon-dark');
    if (iconDark) iconDark.classList.remove('hidden');

    const popGrid = document.getElementById('theme-popover-grid');
    if (popGrid) popGrid.innerHTML = THEMES.map(cardMarkup).join('');
    const settingsGrid = document.getElementById('settings-theme-grid');
    if (settingsGrid) settingsGrid.innerHTML = THEMES.map(cardMarkup).join('');
    const activeTag = document.getElementById('settings-theme-active');
    if (activeTag) activeTag.textContent = theme.name;
  }

  function apply(id, { persist = true, notify = false } = {}) {
    const normalized = id === 'dragons' ? 'volcano' : id;
    const resolved = byId.has(normalized) ? normalized : 'minimal';
    const theme = byId.get(resolved);
    activeId = resolved;

    const root = document.documentElement;
    root.dataset.theme = theme.base;
    root.dataset.themeSkin = theme.id;
    root.dataset.themeAnimated = theme.animated ? 'true' : 'false';

    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) meta.content = theme.base;
    const icon = document.getElementById('brand-icon');
    if (icon) icon.setAttribute('href', theme.base === 'dark' ? '/lysios-mark-reverse-white.svg' : '/lysios-mark-canonical-ink.svg');
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    const computedBg = getComputedStyle(root).getPropertyValue('--bg').trim() || (theme.base === 'light' ? '#f8f7f4' : '#171817');
    if (metaTheme) metaTheme.content = computedBg;
    try {
      window.webkit?.messageHandlers?.setAppearance?.postMessage({ base: theme.base, bg: computedBg });
    } catch {}

    if (theme.animated) startEngine(theme.id);
    else stopEngine();

    if (persist) {
      try {
        localStorage.setItem('g0dc0d3.themeSkin', theme.id);
        localStorage.setItem('g0dc0d3.theme', theme.base);
      } catch {}
    }

    syncThemeUI();
    try {
      window.dispatchEvent(new CustomEvent('godmode:theme-change', { detail: { id: theme.id, base: theme.base } }));
    } catch {}
    if (notify && typeof window.toast === 'function') {
      window.toast(`Theme: ${theme.name}`);
    }
    return theme;
  }

  function resolveSavedTheme() {
    try {
      const rawSkin = localStorage.getItem('g0dc0d3.themeSkin');
      const skin = rawSkin === 'dragons' ? 'volcano' : rawSkin;
      if (skin && byId.has(skin)) return skin;
      const legacy = localStorage.getItem('g0dc0d3.theme');
      if (legacy === 'light') return 'light';
      if (legacy === 'dark') return 'minimal';
    } catch {}
    return matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'minimal';
  }

  function togglePopover(force) {
    const pop = document.getElementById('theme-popover');
    const btn = document.getElementById('theme-toggle');
    if (!pop) return;
    const open = typeof force === 'boolean' ? force : pop.classList.contains('hidden');
    if (open) {
      window.closeAllPopovers?.('theme-popover');
      document.getElementById('welcome-dash-popover')?.classList.add('hidden');
      document.getElementById('welcome-dash-customize-btn')?.setAttribute('aria-expanded', 'false');
    }
    pop.classList.toggle('hidden', !open);
    btn?.setAttribute('aria-expanded', String(open));
    if (open) {
      syncThemeUI();
      requestAnimationFrame(() => (pop.querySelector('.theme-card.is-active') || pop.querySelector('button'))?.focus({ preventScroll: true }));
    }
  }

  function wireControls() {
    const btn = document.getElementById('theme-toggle');
    if (btn && !btn.dataset.themesWired) {
      btn.dataset.themesWired = '1';
      btn.setAttribute('aria-haspopup', 'dialog');
      btn.setAttribute('aria-expanded', 'false');
      btn.addEventListener('click', event => {
        event.stopPropagation();
        document.getElementById('overseer-popover')?.classList.add('hidden');
        document.getElementById('overseer-toggle')?.setAttribute('aria-expanded', 'false');
        togglePopover();
      });
    }

    document.addEventListener('click', event => {
      const card = event.target.closest('[data-select-theme]');
      if (card) {
        const chosen = apply(card.dataset.selectTheme, { persist: true, notify: true });
        if (typeof settingsFeedback === 'function' && document.getElementById('settings-dialog')?.open) {
          settingsFeedback(`Theme switched to ${chosen.name}.`);
        }
        if (card.closest('#theme-popover')) togglePopover(false);
        return;
      }
      if (event.target.closest('[data-close-theme-popover]')) {
        togglePopover(false);
        return;
      }
      const pop = document.getElementById('theme-popover');
      if (pop && !pop.classList.contains('hidden') && !pop.contains(event.target) && !event.target.closest('#theme-toggle')) {
        togglePopover(false);
      }
    });

    window.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        const pop = document.getElementById('theme-popover');
        if (pop && !pop.classList.contains('hidden')) {
          togglePopover(false);
          document.getElementById('theme-toggle')?.focus?.();
        }
      }
    });

    let resizeTimer = null;
    window.addEventListener('resize', () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => { resizeTimer = null; resizeCanvas(); }, 80);
    });
    document.addEventListener('visibilitychange', () => {
      if (!byId.get(activeId)?.animated) return;
      if (document.hidden) {
        if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
      } else if (rafId === null && !reducedMotion.matches && !motionPaused) {
        startEngine(activeId);
      }
    });
    reducedMotion.addEventListener('change', () => {
      if (byId.get(activeId)?.animated) startEngine(activeId);
    });
  }

  window.G0DThemes = {
    list: () => THEMES.slice(),
    current: () => byId.get(activeId) || THEMES[0],
    apply,
    togglePopover,
    syncUI: syncThemeUI,
    setMotionPaused(paused) {
      motionPaused = Boolean(paused);
      const theme = byId.get(activeId);
      document.documentElement.dataset.themeMotion = (reducedMotion.matches || motionPaused) ? 'paused' : 'live';
      if (theme?.animated) startEngine(theme.id);
    },
    setActivityLevel(level) {
      const n = Number(level);
      targetActivity = Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
    },
    getActivityLevel() {
      return targetActivity;
    },
    matchByQuery(q) {
      const s = String(q || '').trim().toLowerCase();
      if (!s) return null;
      if (['obsidian', 'minimal', 'noir', 'mono', 'monochrome'].includes(s)) return byId.get('minimal');
      if (['absinthe', 'sage', 'dark sage', 'classic', 'verdigris', 'wormwood'].includes(s)) return byId.get('obsidian');
      if (['vino', 'wine', 'nocturne', 'oxblood', 'bordeaux', 'burgundy', 'cabernet', 'barolo', 'crimson', 'aubergine'].includes(s)) return byId.get('nocturne');
      if (['bone', 'alabaster', 'light', 'daylight', 'paper', 'ivory'].includes(s)) return byId.get('light');
      if (['caldera', 'vulcan', 'vesuvius', 'vesuvian', 'plinian', 'lava', 'magma', 'volcano', 'dragon', 'dragons'].includes(s)) return byId.get('volcano');
      if (['acid', 'chroma', 'psychedelic', 'melt', 'plasma'].includes(s)) return byId.get('psychedelic');
      if (['phosphor', 'hacker', 'matrix', 'crt', 'terminal', 'cipher'].includes(s)) return byId.get('hacker');
      if (['vapor', 'vaporwave', 'synthwave', 'outrun', 'retrowave', 'laser'].includes(s)) return byId.get('synthwave');
      if (['pantheon', 'ancient', 'roman', 'greek', 'greco', 'greco-roman', 'marble', 'classical', 'rome', 'athens', 'spqr'].includes(s)) return byId.get('ancient');
      if (['nebula', 'celestial', 'astral', 'cosmos', 'cosmic', 'space', 'stars', 'galaxy', 'observatory', 'astrolabe'].includes(s)) return byId.get('celestial');
      if (['vintage', 'mosaic', 'retro', '1995', '95', 'win95', 'classic', 'dialup', 'platinum', 'system7', 'og'].includes(s)) return byId.get('mosaic');
      return THEMES.find(t => t.id === s || t.short.toLowerCase() === s || t.name.toLowerCase().includes(s)) || null;
    }
  };

  wireControls();
  apply(resolveSavedTheme(), { persist: false, notify: false });
})();
