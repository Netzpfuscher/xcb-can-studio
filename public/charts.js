// High-DPI Canvas Time-Series Chart, Sparkline, and SVG Radial Gauges

export class TimeSeriesChart {
  constructor(canvas, tooltipEl, options = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.tooltipEl = tooltipEl;
    this.series = []; // [{ id, label, unit, color, points: [{t, v}] }]
    this.markers = []; // [{ t, label }]
    this.tMin = 0;
    this.tMax = 10;
    this.cursorT = null;
    this.normalized = false;
    this.hoverX = null;
    this.drag = null;
    this.selection = null;
    this.onZoom = options.onZoom || null;
    this.onSeek = options.onSeek || null;
    this.onResetZoom = options.onResetZoom || null;

    this._bindEvents();
  }

  _plotMetrics() {
    const rect = this.canvas.getBoundingClientRect();
    const padL = 58;
    const padR = 18;
    const padT = 18;
    const padB = 30;
    return {
      rect,
      padL,
      padR,
      padT,
      padB,
      plotW: Math.max(1, rect.width - padL - padR),
      plotH: Math.max(1, rect.height - padT - padB),
    };
  }

  _timeAtX(clientX, metrics = this._plotMetrics()) {
    const ratio = Math.max(0, Math.min(1, (clientX - metrics.rect.left - metrics.padL) / metrics.plotW));
    return this.tMin + ratio * (this.tMax - this.tMin);
  }

  _bindEvents() {
    const canvas = this.canvas;

    canvas.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const m = this._plotMetrics();
      const x = e.clientX - m.rect.left;
      if (x < m.padL || x > m.padL + m.plotW) return;
      this.drag = {
        pointerId: e.pointerId,
        startX: Math.max(m.padL, Math.min(m.padL + m.plotW, x)),
        currentX: Math.max(m.padL, Math.min(m.padL + m.plotW, x)),
        startT: this._timeAtX(e.clientX, m),
        moved: false,
      };
      this.selection = null;
      this.hoverX = this.drag.startX;
      if (this.tooltipEl) this.tooltipEl.style.display = "none";
      try { canvas.setPointerCapture(e.pointerId); } catch {}
      this.draw();
      e.preventDefault();
    });

    canvas.addEventListener("pointermove", (e) => {
      const m = this._plotMetrics();
      const x = e.clientX - m.rect.left;
      this.hoverX = this.drag ? Math.max(m.padL, Math.min(m.padL + m.plotW, x)) : x;

      if (this.drag) {
        const x2 = Math.max(m.padL, Math.min(m.padL + m.plotW, x));
        this.drag.currentX = x2;
        if (Math.abs(x2 - this.drag.startX) > 6) this.drag.moved = true;
        this.selection = { startX: this.drag.startX, currentX: x2 };
        if (this.tooltipEl) this.tooltipEl.style.display = "none";
        this.draw();
        e.preventDefault();
        return;
      }

      this.draw();
      this._updateTooltip(e.clientX, e.clientY, m.rect);
    });

    const finishDrag = (e) => {
      if (!this.drag || (e.pointerId !== undefined && e.pointerId !== this.drag.pointerId)) return;
      const m = this._plotMetrics();
      const x = Math.max(m.padL, Math.min(m.padL + m.plotW, e.clientX - m.rect.left));
      const startT = this.drag.startT;
      const endT = this._timeAtX(e.clientX, m);
      const moved = this.drag.moved || Math.abs(x - this.drag.startX) > 6;
      this.drag = null;
      this.selection = null;
      this.hoverX = x;
      try { canvas.releasePointerCapture(e.pointerId); } catch {}
      this.draw();

      if (moved) {
        const t1 = Math.min(startT, endT);
        const t2 = Math.max(startT, endT);
        if (t2 - t1 >= 0.02 && this.onZoom) this.onZoom(t1, t2);
        else if (this.onSeek) this.onSeek(endT);
      } else if (this.onSeek) {
        this.onSeek(endT);
      }
    };

    canvas.addEventListener("pointerup", finishDrag);
    canvas.addEventListener("pointercancel", () => {
      this.drag = null;
      this.selection = null;
      this.draw();
    });
    canvas.addEventListener("pointerleave", () => {
      if (this.drag) return;
      this.hoverX = null;
      if (this.tooltipEl) this.tooltipEl.style.display = "none";
      this.draw();
    });
    canvas.addEventListener("dblclick", (e) => {
      e.preventDefault();
      this.drag = null;
      this.selection = null;
      if (this.onResetZoom) this.onResetZoom();
    });
  }

  setData({ series, markers = [], tMin, tMax, cursorT = null, normalized = false }) {
    this.series = series;
    this.markers = markers;
    this.tMin = tMin;
    this.tMax = Math.max(tMax, tMin + 0.05);
    this.cursorT = cursorT;
    this.normalized = normalized;
    this.draw();
  }

  _updateTooltip(clientX, clientY, rect) {
    if (!this.tooltipEl || this.series.length === 0 || this.hoverX === null) return;
    const padL = 58;
    const padR = 18;
    const w = rect.width;
    const plotW = w - padL - padR;
    if (this.hoverX < padL || this.hoverX > w - padR || plotW <= 0) {
      this.tooltipEl.style.display = "none";
      return;
    }

    const ratio = (this.hoverX - padL) / plotW;
    const tHover = this.tMin + ratio * (this.tMax - this.tMin);

    let html = `<div class="tt-time">t = ${tHover.toFixed(3)} s</div>`;
    for (const s of this.series) {
      if (!s.points.length) continue;
      // Binary search nearest point <= tHover
      let lo = 0;
      let hi = s.points.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (s.points[mid].t <= tHover) lo = mid;
        else hi = mid - 1;
      }
      const pt = s.points[lo];
      const valStr = typeof pt.v === "number" ? Number(pt.v.toFixed(4)).toString() : String(pt.v);
      html += `<div class="tt-row"><span class="tt-dot" style="background:${s.color}"></span><span class="tt-name">${s.label}</span><span class="tt-val">${valStr} ${s.unit || ""}</span></div>`;
    }

    this.tooltipEl.innerHTML = html;
    this.tooltipEl.style.display = "block";
    const ttW = this.tooltipEl.offsetWidth || 180;
    const left = this.hoverX + 16 + ttW > w ? this.hoverX - ttW - 12 : this.hoverX + 16;
    this.tooltipEl.style.left = `${Math.max(4, left)}px`;
    this.tooltipEl.style.top = `14px`;
  }

  draw() {
    const dpr = window.devicePixelRatio || 1;
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(300, rect.width);
    const h = Math.max(200, rect.height);
    if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
    }

    const ctx = this.ctx;
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const padL = 58;
    const padR = 18;
    const padT = 18;
    const padB = 30;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;

    // Background grid
    ctx.strokeStyle = "rgba(148, 163, 184, 0.12)";
    ctx.lineWidth = 1;
    ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillStyle = "#94a3b8";

    if (this.series.length === 0) {
      ctx.fillStyle = "#64748b";
      ctx.font = "13px system-ui, -apple-system, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("Select signals from the left panel or Discovery Workbench to plot them here", w / 2, h / 2);
      ctx.restore();
      return;
    }

    // Compute Y ranges
    let globalMin = Infinity;
    let globalMax = -Infinity;
    const ranges = this.series.map((s) => {
      let mn = Infinity;
      let mx = -Infinity;
      for (const p of s.points) {
        if (p.t < this.tMin || p.t > this.tMax) continue;
        if (p.v < mn) mn = p.v;
        if (p.v > mx) mx = p.v;
      }
      if (mn === Infinity && s.points.length) {
        mn = s.points[0].v;
        mx = s.points[0].v;
      }
      if (mn === mx) {
        const pad = Math.abs(mn) > 1 ? Math.abs(mn) * 0.05 : 1;
        mn -= pad;
        mx += pad;
      } else {
        const span = mx - mn;
        mn -= span * 0.08;
        mx += span * 0.08;
      }
      if (mn < globalMin) globalMin = mn;
      if (mx > globalMax) globalMax = mx;
      return { mn, mx };
    });

    if (globalMin === Infinity) {
      globalMin = 0;
      globalMax = 1;
    }

    // Horizontal gridlines
    const yTicks = 5;
    for (let i = 0; i <= yTicks; i++) {
      const y = padT + (plotH * i) / yTicks;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(w - padR, y);
      ctx.stroke();

      const val = this.normalized
        ? 100 - (100 * i) / yTicks
        : globalMax - ((globalMax - globalMin) * i) / yTicks;
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      const label = this.normalized ? `${Math.round(val)}%` : formatCompact(val);
      ctx.fillText(label, padL - 8, y);
    }

    // Vertical time gridlines
    const xTicks = 6;
    for (let i = 0; i <= xTicks; i++) {
      const x = padL + (plotW * i) / xTicks;
      ctx.beginPath();
      ctx.moveTo(x, padT);
      ctx.lineTo(x, h - padB);
      ctx.stroke();

      const tVal = this.tMin + ((this.tMax - this.tMin) * i) / xTicks;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillText(`${tVal.toFixed(2)}s`, x, h - padB + 8);
    }

    // Clip plot area
    ctx.save();
    ctx.beginPath();
    ctx.rect(padL, padT, plotW, plotH);
    ctx.clip();

    // Draw series
    this.series.forEach((s, idx) => {
      if (!s.points.length) return;
      const mn = this.normalized ? ranges[idx].mn : globalMin;
      const mx = this.normalized ? ranges[idx].mx : globalMax;
      const span = mx - mn || 1;

      ctx.strokeStyle = s.color;
      ctx.lineWidth = 2;
      ctx.beginPath();

      let started = false;
      let prevX = null;
      let prevY = null;

      // Downsample if huge number of points for crisp 60fps rendering
      const step = Math.max(1, Math.floor(s.points.length / 2500));
      for (let i = 0; i < s.points.length; i += step) {
        const pt = s.points[i];
        const x = padL + ((pt.t - this.tMin) / (this.tMax - this.tMin)) * plotW;
        const y = padT + plotH - ((pt.v - mn) / span) * plotH;
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          // Step-hold feel or crisp linear join
          ctx.lineTo(x, prevY);
          ctx.lineTo(x, y);
        }
        prevX = x;
        prevY = y;
      }
      // Include final point
      const last = s.points[s.points.length - 1];
      if (last) {
        const lx = padL + ((last.t - this.tMin) / (this.tMax - this.tMin)) * plotW;
        const ly = padT + plotH - ((last.v - mn) / span) * plotH;
        if (started) {
          ctx.lineTo(lx, prevY);
          ctx.lineTo(lx, ly);
        }
      }
      ctx.stroke();
    });

    // Markers
    if (this.markers && this.markers.length > 0) {
      ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
      for (const mk of this.markers) {
        if (mk.t < this.tMin || mk.t > this.tMax) continue;
        const mx = padL + ((mk.t - this.tMin) / (this.tMax - this.tMin)) * plotW;
        ctx.strokeStyle = "rgba(251, 191, 36, 0.85)";
        ctx.lineWidth = 1.5;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(mx, padT);
        ctx.lineTo(mx, padT + plotH);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = "rgba(251, 191, 36, 0.95)";
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText(`⚑ ${mk.label}`, mx + 4, padT + 3);
      }
    }

    // Live cursor line
    if (this.cursorT !== null && this.cursorT >= this.tMin && this.cursorT <= this.tMax) {
      const cx = padL + ((this.cursorT - this.tMin) / (this.tMax - this.tMin)) * plotW;
      ctx.strokeStyle = "rgba(56, 189, 248, 0.85)";
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(cx, padT);
      ctx.lineTo(cx, padT + plotH);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Hover line
    if (this.hoverX !== null && this.hoverX >= padL && this.hoverX <= w - padR) {
      ctx.strokeStyle = "rgba(226, 232, 240, 0.4)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(this.hoverX, padT);
      ctx.lineTo(this.hoverX, padT + plotH);
      ctx.stroke();
    }

    // Drag-to-zoom selection
    if (this.selection) {
      const x1 = Math.max(padL, Math.min(w - padR, Math.min(this.selection.startX, this.selection.currentX)));
      const x2 = Math.max(padL, Math.min(w - padR, Math.max(this.selection.startX, this.selection.currentX)));
      if (x2 - x1 >= 1) {
        ctx.fillStyle = "rgba(56, 189, 248, 0.16)";
        ctx.fillRect(x1, padT, x2 - x1, plotH);
        ctx.strokeStyle = "rgba(56, 189, 248, 0.75)";
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(x1, padT);
        ctx.lineTo(x1, padT + plotH);
        ctx.moveTo(x2, padT);
        ctx.lineTo(x2, padT + plotH);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    ctx.restore();
    ctx.restore();
  }
}

export function drawSparkline(canvas, points, color = "#38bdf8") {
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(160, rect.width || 240);
  const h = Math.max(48, rect.height || 56);
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);

  if (!points.length) {
    ctx.restore();
    return;
  }

  let mn = Infinity;
  let mx = -Infinity;
  for (const p of points) {
    if (p.v < mn) mn = p.v;
    if (p.v > mx) mx = p.v;
  }
  if (mn === mx) {
    mn -= 1;
    mx += 1;
  }
  const t0 = points[0].t;
  const tSpan = Math.max(points[points.length - 1].t - t0, 0.001);

  ctx.strokeStyle = color;
  ctx.lineWidth = 1.75;
  ctx.beginPath();
  const step = Math.max(1, Math.floor(points.length / 400));
  for (let i = 0; i < points.length; i += step) {
    const x = ((points[i].t - t0) / tSpan) * (w - 8) + 4;
    const y = h - 6 - ((points[i].v - mn) / (mx - mn)) * (h - 12);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();
  ctx.restore();
}

export function createGaugeSvg(value, min, max, color, unit) {
  const safeMin = Number.isFinite(min) ? min : 0;
  const safeMax = Number.isFinite(max) && max > safeMin ? max : safeMin + 100;
  const clamped = Math.max(safeMin, Math.min(safeMax, value));
  const frac = (clamped - safeMin) / (safeMax - safeMin);

  // 240-degree arc from 150deg to 390deg
  const r = 44;
  const cx = 60;
  const cy = 58;
  const startAngle = (150 * Math.PI) / 180;
  const endAngle = (390 * Math.PI) / 180;
  const valAngle = startAngle + frac * (endAngle - startAngle);

  const arcPath = (a1, a2) => {
    const x1 = cx + r * Math.cos(a1);
    const y1 = cy + r * Math.sin(a1);
    const x2 = cx + r * Math.cos(a2);
    const y2 = cy + r * Math.sin(a2);
    const largeArc = a2 - a1 > Math.PI ? 1 : 0;
    return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
  };

  const valText = Number.isFinite(value) ? formatCompact(value) : "--";

  return `
    <svg viewBox="0 0 120 96" class="gauge-svg">
      <path d="${arcPath(startAngle, endAngle)}" fill="none" stroke="rgba(148,163,184,0.18)" stroke-width="8" stroke-linecap="round"/>
      ${frac > 0.002 ? `<path d="${arcPath(startAngle, valAngle)}" fill="none" stroke="${color}" stroke-width="8" stroke-linecap="round"/>` : ""}
      <text x="60" y="56" text-anchor="middle" class="gauge-val-text">${valText}</text>
      <text x="60" y="72" text-anchor="middle" class="gauge-unit-text">${escapeHtml(unit || "")}</text>
      <text x="18" y="90" text-anchor="start" class="gauge-bound-text">${formatCompact(safeMin)}</text>
      <text x="102" y="90" text-anchor="end" class="gauge-bound-text">${formatCompact(safeMax)}</text>
    </svg>
  `;
}

function formatCompact(v) {
  if (!Number.isFinite(v)) return "0";
  if (Math.abs(v) >= 10000) return v.toFixed(0);
  if (Math.abs(v) >= 100) return Number(v.toFixed(1)).toString();
  return Number(v.toFixed(3)).toString();
}

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
