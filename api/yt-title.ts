import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * The sidebar TV's YouTube queue (src/data/youtube.ts): a video's title and
 * channel, from YouTube's own public oEmbed (no key). The browser cannot ask
 * YouTube for it itself (no CORS), so this does.
 *
 *   GET /api/yt-title?id=<11-character video id>
 *   -> { title, author }   or 404 when the video is gone, private or not embeddable
 */
const ID_RE = /^[A-Za-z0-9_-]{11}$/;

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const id = new URL(req.url ?? "", "http://x").searchParams.get("id") ?? "";
  res.setHeader("Content-Type", "application/json");
  if (!ID_RE.test(id)) {
    res.statusCode = 400;
    return res.end(JSON.stringify({ error: "Bad video id" }));
  }
  try {
    const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`);
    if (!r.ok) {
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "That video can't be played here" }));
    }
    const body = (await r.json()) as { title?: string; author_name?: string };
    // titles do not change often: a day in the browser and at Vercel's edge
    res.setHeader("Cache-Control", "public, max-age=86400, s-maxage=86400");
    res.end(JSON.stringify({ title: String(body.title ?? "").slice(0, 200), author: String(body.author_name ?? "").slice(0, 100) }));
  } catch {
    res.statusCode = 502;
    res.end(JSON.stringify({ error: "YouTube did not answer" }));
  }
}
