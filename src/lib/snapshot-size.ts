// Codex resamples large tool images before sending them to the model.
// Draw text and thin lines at the final resolution instead. Its standard
// image budget counts 32 px patches, including partially filled ones.
export function snapshotSize(width: number, height: number) {
  const patch = 32
  const budget = 2500
  const side = 2048 / patch
  let scale = 0
  // Find the largest grid that fits this aspect ratio in both orientations.
  for (let cols = 1; cols <= side; cols++) {
    const rows = Math.min(side, Math.floor(budget / cols))
    scale = Math.max(scale, Math.min((cols * patch) / width, (rows * patch) / height, 3))
  }
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}
