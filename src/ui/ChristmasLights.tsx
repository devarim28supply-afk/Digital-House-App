import { For, Show, createEffect, onCleanup } from "solid-js";
import { type XmasLights, xmasLights } from "../data/xmasLights";

/**
 * Tiny multicolor fairy lights on a thin wire, hung in loose loops around the
 * edge of the screen. The wire is fixed at the edge every so often and sags a
 * little inward between, so the lights hang slightly over what is near the
 * edge. Clicks pass through them. Drawn on four thin canvases, one per edge,
 * so only the edges are redrawn.
 *
 * twinkle: each light slowly dims and brightens on its own.
 * chase: a wave of light runs around the screen.
 * steady: all on, drawn once, nothing moves.
 */

const COLORS = ["#ff3b3b", "#38e05a", "#3b8cff", "#ffd23b", "#ff5fd2", "#ff9a2e"];
const STRIP = 42; // how far in from the edge the lights can reach (CSS px)
const SPAN = 140; // between two points where the wire is fixed to the edge
const GAP = 22; // between two lights on the wire
const SAG = 19; // how far the wire hangs in at the middle of a loop
const INSET = 2; // the wire's fixed points, just inside the edge
const FPS = 30;

type Bulb = { x: number; y: number; color: number; phase: number; speed: number; along: number };
type Wire = { x0: number; y0: number; cx: number; cy: number; x1: number; y1: number };
type Edge = "top" | "right" | "bottom" | "left";

/** The wire's loops and the lights on them, for a screen this size. */
function layout(W: number, H: number) {
  const bulbs: Bulb[] = [];
  const wires: Wire[] = [];
  // clockwise from the top left corner; n is the direction "inward"
  const edges = [
    { ax: 0, ay: 0, bx: W, by: 0, nx: 0, ny: 1 },
    { ax: W, ay: 0, bx: W, by: H, nx: -1, ny: 0 },
    { ax: W, ay: H, bx: 0, by: H, nx: 0, ny: -1 },
    { ax: 0, ay: H, bx: 0, by: 0, nx: 1, ny: 0 },
  ];
  let index = 0;
  let travelled = 0;
  for (const e of edges) {
    const len = Math.hypot(e.bx - e.ax, e.by - e.ay);
    const spans = Math.max(1, Math.round(len / SPAN));
    for (let s = 0; s < spans; s++) {
      const t0 = s / spans;
      const t1 = (s + 1) / spans;
      const p = (t: number, off: number) => ({ x: e.ax + (e.bx - e.ax) * t + e.nx * off, y: e.ay + (e.by - e.ay) * t + e.ny * off });
      const a = p(t0, INSET);
      const b = p(t1, INSET);
      const c = p((t0 + t1) / 2, INSET + SAG * 2); // a quadratic curve's control point at twice the sag
      wires.push({ x0: a.x, y0: a.y, cx: c.x, cy: c.y, x1: b.x, y1: b.y });
      const spanLen = len / spans;
      const count = Math.max(3, Math.round(spanLen / GAP));
      for (let j = 0; j < count; j++) {
        const u = (j + 0.5) / count;
        const q = { x: (1 - u) * (1 - u) * a.x + 2 * u * (1 - u) * c.x + u * u * b.x, y: (1 - u) * (1 - u) * a.y + 2 * u * (1 - u) * c.y + u * u * b.y };
        bulbs.push({ x: q.x, y: q.y, color: index % COLORS.length, phase: Math.random() * Math.PI * 2, speed: 0.6 + Math.random() * 1.4, along: travelled + u * spanLen });
        index++;
      }
      travelled += spanLen;
    }
  }
  return { bulbs, wires, perimeter: travelled };
}

/** A soft glow for each color, made once, so each frame only copies pictures. */
function glows(dpr: number) {
  const size = Math.ceil(26 * dpr);
  return COLORS.map((color) => {
    const c = document.createElement("canvas");
    c.width = c.height = size;
    const g = c.getContext("2d")!;
    const r = size / 2;
    const grad = g.createRadialGradient(r, r, 0, r, r, r);
    grad.addColorStop(0, color + "cc");
    grad.addColorStop(0.25, color + "66");
    grad.addColorStop(1, color + "00");
    g.fillStyle = grad;
    g.fillRect(0, 0, size, size);
    return c;
  });
}

function brightness(b: Bulb, mode: XmasLights, t: number, perimeter: number) {
  if (mode === "twinkle") {
    const s = Math.sin(t * b.speed + b.phase);
    return 0.25 + 0.75 * (0.5 + 0.5 * s) ** 2;
  }
  if (mode === "chase") {
    // three waves of light running clockwise around the screen
    const wave = (b.along / perimeter) * 3 - t * 0.35;
    const k = 0.5 + 0.5 * Math.cos(wave * Math.PI * 2);
    return 0.18 + 0.82 * k ** 6;
  }
  return 1;
}

function Strip(props: { edge: Edge }) {
  let canvas!: HTMLCanvasElement;
  createEffect(() => {
    const mode = xmasLights();
    if (mode === "off") return;
    const g = canvas.getContext("2d")!;
    let dpr = 1;
    let rect = { x: 0, y: 0, w: 0, h: 0 };
    let world = layout(1, 1);
    let mine: Bulb[] = [];
    let sprites: HTMLCanvasElement[] = [];

    const size = () => {
      const W = window.innerWidth;
      const H = window.innerHeight;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      rect =
        props.edge === "top" ? { x: 0, y: 0, w: W, h: STRIP }
        : props.edge === "bottom" ? { x: 0, y: H - STRIP, w: W, h: STRIP }
        : props.edge === "left" ? { x: 0, y: STRIP, w: STRIP, h: Math.max(0, H - STRIP * 2) }
        : { x: W - STRIP, y: STRIP, w: STRIP, h: Math.max(0, H - STRIP * 2) };
      canvas.style.left = `${rect.x}px`;
      canvas.style.top = `${rect.y}px`;
      canvas.style.width = `${rect.w}px`;
      canvas.style.height = `${rect.h}px`;
      canvas.width = Math.round(rect.w * dpr);
      canvas.height = Math.round(rect.h * dpr);
      world = layout(W, H);
      const pad = 14;
      mine = world.bulbs.filter((b) => b.x > rect.x - pad && b.x < rect.x + rect.w + pad && b.y > rect.y - pad && b.y < rect.y + rect.h + pad);
      sprites = glows(dpr);
    };

    const draw = (t: number) => {
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, canvas.width, canvas.height);
      g.setTransform(dpr, 0, 0, dpr, -rect.x * dpr, -rect.y * dpr);
      // the wire
      g.strokeStyle = "rgba(58, 92, 66, 0.9)";
      g.lineWidth = 1.1;
      g.beginPath();
      for (const w of world.wires) {
        g.moveTo(w.x0, w.y0);
        g.quadraticCurveTo(w.cx, w.cy, w.x1, w.y1);
      }
      g.stroke();
      // the lights: a glow, then a small bright dot
      const half = 13;
      for (const b of mine) {
        const k = brightness(b, mode, t, world.perimeter);
        g.globalAlpha = k;
        g.drawImage(sprites[b.color], b.x - half, b.y - half, half * 2, half * 2);
        g.globalAlpha = 0.45 + 0.55 * k;
        g.fillStyle = COLORS[b.color];
        g.beginPath();
        g.arc(b.x, b.y, 2.1, 0, Math.PI * 2);
        g.fill();
        g.globalAlpha = 0.35 + 0.65 * k;
        g.fillStyle = "#fff";
        g.beginPath();
        g.arc(b.x - 0.5, b.y - 0.5, 0.9, 0, Math.PI * 2);
        g.fill();
      }
      g.globalAlpha = 1;
    };

    size();
    let frame = 0;
    let last = 0;
    const tick = (now: number) => {
      frame = requestAnimationFrame(tick);
      if (now - last < 1000 / FPS) return;
      last = now;
      draw(now / 1000);
    };
    const onResize = () => {
      size();
      draw(performance.now() / 1000);
    };
    window.addEventListener("resize", onResize);
    if (mode === "steady") draw(0);
    else frame = requestAnimationFrame(tick);
    onCleanup(() => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", onResize);
    });
  });
  return <canvas ref={canvas} class="xmas-strip" aria-hidden="true" style={{ position: "fixed", "pointer-events": "none", "z-index": 9000 }} />;
}

export function ChristmasLights() {
  return (
    <Show when={xmasLights() !== "off"}>
      <For each={["top", "right", "bottom", "left"] as Edge[]}>{(edge) => <Strip edge={edge} />}</For>
    </Show>
  );
}
