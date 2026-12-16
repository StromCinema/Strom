import React, { useEffect, useMemo, useRef, useState } from 'react';
import { registerLiveKeys } from './liveStreams.js';

// Live TV tab (Windows app, Android TV, Samsung, LG): the channels of one Live TV category, as a grid under the tab row.
// Keys (the same names as everywhere in the app, see input.js):
//   in the bar:  left / right = another group, down = the grid, up = the tabs, typing = search
//   in the grid: arrows move, OK plays (and Up / Down in the player change channel), play/pause or yellow key = favourite, Back = clear the search, then the tabs
// canType: a keyboard is there (the Windows app); on a TV remote the group bar is the filter and there is no search.
const ROW_H = 6.4;                 // rem, one row of channel tiles
const groupsOf = (c) => String(c.group || '').split(';').map((x) => x.trim()).filter(Boolean);
const initials = (name) => { const w = String(name).replace(/[^A-Za-z0-9\u00C0-\u024F ]/g, '').split(' ').filter(Boolean); return ((w[0] || '?')[0] + (w[1] ? w[1][0] : '')).toUpperCase(); };

export default function LiveTv({ payload, active, keysRef, canType = true, onTabs, onLeave, onPlay, onFavorite, onReload }) {
  const all = useMemo(() => (payload && Array.isArray(payload.channels) ? payload.channels : []), [payload]);
  const [group, setGroup] = useState('all');          // 'all' | 'fav' | 'g:<name>'
  const [query, setQuery] = useState('');
  const [sel, setSel] = useState(0);
  const [zone, setZone] = useState('grid');          // bar | grid
  const [top, setTop] = useState(0);                 // first visible row
  const [size, setSize] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
  const wrap = useRef(null);

  useEffect(() => { registerLiveKeys(); }, []);   // Samsung only delivers the yellow key to an app that asks for it
  useEffect(() => { const f = () => setSize({ w: window.innerWidth, h: window.innerHeight }); window.addEventListener('resize', f); return () => window.removeEventListener('resize', f); }, []);
  // the server is still reading playlists: look again now and then
  useEffect(() => { if (!(payload && payload.reading)) return undefined; const t = setInterval(onReload, 4000); return () => clearInterval(t); }, [payload, onReload]);

  const groups = useMemo(() => {
    const n = {};
    all.forEach((c) => groupsOf(c).forEach((g) => { n[g] = (n[g] || 0) + 1; }));
    const list = [{ id: 'all', label: `All channels (${all.length})` }, { id: 'fav', label: `★ Favourites (${all.filter((c) => c.fav).length})` }];
    Object.keys(n).sort((a, b) => a.localeCompare(b)).forEach((g) => list.push({ id: `g:${g}`, label: `${g} (${n[g]})` }));
    return list;
  }, [all]);
  const gi = Math.max(0, groups.findIndex((g) => g.id === group));

  const list = useMemo(() => {
    const q = query.trim().toLowerCase();
    return all.filter((c) => {
      if (group === 'fav' && !c.fav) return false;
      if (group.startsWith('g:') && !groupsOf(c).includes(group.slice(2))) return false;
      return !q || c.name.toLowerCase().includes(q);
    }).sort((a, b) => (b.fav ? 1 : 0) - (a.fav ? 1 : 0) || a.name.localeCompare(b.name));
  }, [all, group, query]);

  const cols = Math.max(2, Math.floor((size.w * 0.91) / 300));
  const rem = size.h / 45;
  const rows = Math.max(2, Math.floor((size.h - 9.5 * rem) / (ROW_H * rem)));
  const s = Math.min(sel, Math.max(0, list.length - 1));
  const selRow = Math.floor(s / cols);
  useEffect(() => { setTop((t) => (selRow < t ? selRow : selRow >= t + rows ? selRow - rows + 1 : t)); }, [selRow, rows]);
  // a favourite moves up the list: the cursor stays on the same channel
  const selId = useRef(null);
  selId.current = list[s] ? list[s].id : selId.current;
  const watched = useRef(null);                    // the channel the player was on when it closed: the cursor goes there once the list is fresh
  useEffect(() => { const want = watched.current || selId.current; watched.current = null; const i = want ? list.findIndex((c) => c.id === want) : -1; if (i >= 0) setSel(i); }, [list]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { selId.current = null; setSel(0); setTop(0); }, [group, query]);
  const firstRow = Math.min(top, Math.max(0, Math.ceil(list.length / cols) - rows));
  const shown = list.slice(firstRow * cols, (firstRow + rows) * cols);

  const toggleFav = async (c) => { if (c) await onFavorite(c.id); };
  const play = (i) => { Promise.resolve(onPlay(list, i)).then((r) => { if (r && r.channelId) watched.current = r.channelId; }).catch(() => {}); };

  keysRef.current = (name, e) => {
    if (name === 'char' && e && e.key && e.key.length === 1) { if (!canType) return false; setQuery((q) => (q + e.key).slice(0, 30)); return true; }
    if (name === 'backspace') { if (!canType) return false; setQuery((q) => q.slice(0, -1)); return true; }
    if (name === 'back') { if (query) setQuery(''); else if (group !== 'all') setGroup('all'); else onLeave(); return true; }
    if (zone === 'bar') {
      if (name === 'left') setGroup(groups[Math.max(0, gi - 1)].id);
      else if (name === 'right') setGroup(groups[Math.min(groups.length - 1, gi + 1)].id);
      else if (name === 'down' || name === 'enter') { if (list.length) setZone('grid'); }
      else if (name === 'up') onTabs();
      else return false;
      return true;
    }
    if (name === 'left') setSel(Math.max(0, s - 1));
    else if (name === 'right') setSel(Math.min(list.length - 1, s + 1));
    else if (name === 'down') setSel(Math.min(list.length - 1, s + cols));
    else if (name === 'up') { if (s >= cols) setSel(s - cols); else setZone('bar'); }
    else if (name === 'enter') { if (list[s]) play(s); }
    else if (name === 'playpause' || name === 'yellow') toggleFav(list[s]);
    else return false;
    return true;
  };
  useEffect(() => { if (!list.length) setZone('bar'); }, [list.length]);

  const onWheel = (e) => setTop((t) => Math.max(0, Math.min(Math.ceil(list.length / cols) - rows, t + (e.deltaY > 0 ? 1 : -1))));
  let empty = '';
  if (!payload) empty = 'Loading channels…';
  else if (!all.length) empty = payload.reading ? 'Reading the playlists… channels appear by themselves.' : 'No channels yet. Add a playlist in the Strøm app on your computer: Settings → Live TV.';
  else if (!list.length) empty = group === 'fav' && !query ? 'No favourites yet. Press the yellow (or play/pause) key on a channel, or click its star.' : 'No channel matches.';

  return (
    <section className="live" ref={wrap} onWheel={onWheel}>
      <div className={`live-bar ${active && zone === 'bar' ? 'is-focus' : ''}`}>
        <button type="button" tabIndex={-1} className="live-arrow" onClick={() => setGroup(groups[Math.max(0, gi - 1)].id)} aria-label="Previous group">‹</button>
        <span className="live-group">{groups[gi] ? groups[gi].label : ''}</span>
        <button type="button" tabIndex={-1} className="live-arrow" onClick={() => setGroup(groups[Math.min(groups.length - 1, gi + 1)].id)} aria-label="Next group">›</button>
        {canType ? <span className="live-search">{query ? <>Search: <b>{query}</b></> : 'Type to search'}</span> : null}
      </div>
      {empty ? <p className="live-empty">{empty}</p> : (
        <div className="live-grid" style={{ '--cols': cols, '--rowh': `${ROW_H}rem` }}>
          {shown.map((c, k) => {
            const i = firstRow * cols + k;
            return (
              <button key={c.id} type="button" tabIndex={-1} className={`ch ${i === s ? 'sel' : ''} ${i === s && active && zone === 'grid' ? 'is-focus' : ''} ${c.health === 'dead' ? 'dead' : ''}`}
                onClick={() => { setSel(i); setZone('grid'); play(i); }} aria-label={c.name}>
                <span className="ch-logo">{initials(c.name)}{c.logo && /^https?:\/\//i.test(c.logo) ? <img src={c.logo} alt="" loading="lazy" referrerPolicy="no-referrer" onError={(e) => e.currentTarget.remove()} /> : null}</span>
                <span className="ch-text"><b>{c.name}</b><i>{[groupsOf(c)[0], c.res ? `${c.res}p` : '', c.not247 ? 'not 24/7' : '', c.health === 'dead' ? 'did not work' : ''].filter(Boolean).join(' · ')}</i></span>
                <span className={`ch-star ${c.fav ? 'on' : ''}`} role="button" aria-label={c.fav ? 'Remove from favourites' : 'Add to favourites'} onClick={(e) => { e.stopPropagation(); toggleFav(c); }}>{c.fav ? '★' : '☆'}</span>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}
