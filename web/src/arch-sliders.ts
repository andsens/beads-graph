// Sliders for the related arches (aim-fal.76), dev mode only: Anders tunes the parallax (eye) and the depth (share,
// max, drop) live. Each value persists in localStorage; the box prints them so he can say what he settled on.
import { ARCH } from "./depth";

interface Slider {
  key: "eye" | "share" | "max" | "drop";
  label: string;
  min: number;
  max: number;
  step: number;
}

const SLIDERS: Slider[] = [
  { key: "eye", label: "parallax: eye (lower = stronger)", min: 100, max: 2000, step: 10 },
  { key: "share", label: "depth: share of the chord", min: 0, max: 1, step: 0.01 },
  { key: "max", label: "depth: limit, eased towards (layout units)", min: 0, max: 1500, step: 10 },
  { key: "drop", label: "drop on screen per depth", min: 0, max: 2, step: 0.05 },
];

const STORE = "beads-graph.dev.arch";

export function archSliders(onChange: () => void): HTMLElement {
  const defaults = { ...ARCH };
  let saved: Record<string, number> = {};
  try {
    saved = JSON.parse(localStorage.getItem(STORE) ?? "{}") as Record<string, number>;
  } catch {
    saved = {};
  }
  const box = document.createElement("div");
  box.id = "arch-sliders";
  const values = document.createElement("code");
  const print = () => (values.textContent = SLIDERS.map((s) => `${s.key} ${ARCH[s.key]}`).join(", "));
  for (const s of SLIDERS) {
    const v = saved[s.key];
    if (typeof v === "number" && Number.isFinite(v)) ARCH[s.key] = v;
    const row = document.createElement("label");
    const name = document.createElement("span");
    name.textContent = s.label;
    const input = document.createElement("input");
    input.type = "range";
    input.min = String(s.min);
    input.max = String(s.max);
    input.step = String(s.step);
    input.value = String(ARCH[s.key]);
    input.addEventListener("input", () => {
      ARCH[s.key] = Number(input.value);
      saved[s.key] = ARCH[s.key];
      localStorage.setItem(STORE, JSON.stringify(saved));
      print();
      onChange();
    });
    row.append(name, input);
    box.append(row);
  }
  const reset = document.createElement("button");
  reset.className = "secondary";
  reset.textContent = "Reset";
  reset.addEventListener("click", () => {
    localStorage.removeItem(STORE);
    saved = {};
    for (const s of SLIDERS) ARCH[s.key] = defaults[s.key];
    box.querySelectorAll<HTMLInputElement>("input").forEach((el, i) => (el.value = String(ARCH[SLIDERS[i]!.key])));
    print();
    onChange();
  });
  const foot = document.createElement("div");
  foot.append(values, reset);
  box.append(foot);
  print();
  onChange();
  return box;
}
