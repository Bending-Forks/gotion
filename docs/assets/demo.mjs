export function visibleVideo(videos, top, bottom) {
  let best;
  let coverage = .5;
  let distance = Infinity;
  for (const video of videos) {
    const rect = video.getBoundingClientRect();
    const height = Math.min(rect.bottom - rect.top, bottom - top);
    if (height <= 0) continue;
    const visible = Math.min(rect.bottom, bottom) - Math.max(rect.top, top);
    const ratio = visible / height;
    const centre = Math.abs(rect.top + rect.bottom - top - bottom);
    if (ratio > coverage || (ratio === coverage && centre < distance)) {
      best = video;
      coverage = ratio;
      distance = centre;
    }
  }
  return best;
}
