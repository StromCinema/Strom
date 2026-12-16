// Does this LG TV need the sound of a film converted? The same rule as the LG player (liveHls.js): DTS, TrueHD, FLAC, PCM,
// Opus and Vorbis are converted to Dolby Digital while playing.
import { needsLiveAudio } from './liveHls.js';

export function useNeedsSound() { return needsLiveAudio; }
