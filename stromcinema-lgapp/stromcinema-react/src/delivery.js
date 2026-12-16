// How a film reaches this TV: Direct, Sound converted or Picture converted.
// Your own films: the TV plays the file itself, so only the sound can need converting (needsSound decides, with the same
// rule as playback). A friend's films: their server says (it converts by its Remote quality).
const RANK = { direct: 0, sound: 1, picture: 2 };
export const SHORT = { direct: 'DIRECT', sound: '♪ SOUND', picture: '▣ PICTURE' };

function own(codec, needsSound) {
  if (!codec) return null;   // not read yet on the server
  return needsSound(codec)
    ? { kind: 'sound', label: 'Sound converted', why: `${codec} → Dolby Digital on this TV` }
    : { kind: 'direct', label: 'Direct', why: 'The original file plays on this TV' };
}
const one = (x, needsSound) => (x.remote ? x.delivery || null : own(x.audioCodec, needsSound));

/** a film's verdict, or a series' heaviest episode; null when unknown */
export function verdictFor(m, needsSound) {
  if (!m) return null;
  if (!m.seasons) return one(m, needsSound);
  let worst = null;
  for (const s of m.seasons) for (const e of s.episodes || []) { const v = one(e, needsSound); if (v && (!worst || RANK[v.kind] > RANK[worst.kind])) worst = v; }
  return worst;
}
