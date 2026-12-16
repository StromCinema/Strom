// Does this TV need the sound of a film converted? The same rule as playback (convert.js): TrueHD / DTS that the TV or
// Shield cannot pass through, unless audio conversion is turned off. The PC app (mpv) plays everything.
import { useCallback, useEffect, useState } from 'react';
import { getAudioSupport, isDesktop } from './native.js';
import { familyOf } from './convert.js';

export function useNeedsSound(settings) {
  const [sup, setSup] = useState(null);
  useEffect(() => { let dead = false; getAudioSupport().then((s) => { if (!dead) setSup(s); }).catch(() => {}); return () => { dead = true; }; }, []);
  return useCallback((codec) => {
    if (isDesktop || settings.audioConvert === 'off') return false;
    const fam = familyOf(codec);
    return !!fam && !(sup && sup[fam]);
  }, [sup, settings.audioConvert]);
}
