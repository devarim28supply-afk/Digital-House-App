/**
 * The mouse is off the page (Kaalob): the videochat's buttons slide down out of the way a moment after
 * the mouse leaves cozycave, and slide back in from the bottom as soon as it is over the page again.
 * Sets html[data-mouse-away]; the slide itself is in app.css. Only with a mouse: a touch screen has no
 * "away", so nothing changes there.
 */
const AWAY_MS = 1000;

if (typeof window !== "undefined" && window.matchMedia("(pointer: fine)").matches) {
  const root = document.documentElement;
  let timer: number | undefined;
  const back = () => {
    window.clearTimeout(timer);
    timer = undefined;
    if (root.dataset.mouseAway !== undefined) delete root.dataset.mouseAway;
  };
  root.addEventListener("mouseleave", () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => (root.dataset.mouseAway = ""), AWAY_MS);
  });
  root.addEventListener("mouseenter", back);
  root.addEventListener("mousemove", () => {
    if (timer !== undefined || root.dataset.mouseAway !== undefined) back();
  });
}

export {};
