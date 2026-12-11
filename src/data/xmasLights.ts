import { createSignal } from "solid-js";

/**
 * Christmas lights around the edge of the screen (Settings > Appearance),
 * each person's own choice in this browser. Off for everyone until they turn
 * them on. ui/ChristmasLights.tsx draws them.
 */
export type XmasLights = "off" | "twinkle" | "chase" | "steady";

const KEY = "dh_xmas_lights";
function read(): XmasLights {
  try {
    const v = localStorage.getItem(KEY);
    return v === "twinkle" || v === "chase" || v === "steady" ? v : "off";
  } catch {
    return "off";
  }
}

const [xmasLights, setNow] = createSignal<XmasLights>(read());
export { xmasLights };

export function setXmasLights(next: XmasLights) {
  setNow(next);
  try {
    localStorage.setItem(KEY, next);
  } catch {
    /* a private window: it lasts for this visit */
  }
}

window.addEventListener("storage", (event) => {
  if (event.key === KEY) setNow(read());
});
