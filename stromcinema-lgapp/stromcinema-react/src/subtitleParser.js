// Turns subtitle text (SRT, WebVTT or ASS/SSA) into a sorted list of cues: [{ start, end, text }] (seconds).

// "00:00:01,500" (SRT), "00:01.500" / "01:02:03.456" (WebVTT), "0:00:01.23" (ASS)
const toSeconds = (value) => {
  const m = String(value).trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/);
  if (!m) return null;
  return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number('0.' + m[4]);
};

const cleanText = (text) =>
  text
    .replace(/\{\\[^}]*\}/g, '')   // ASS override tags like {\an8}
    .replace(/<[^>]+>/g, '')       // <i>, </i>, <b>, <c.color> ...
    .replace(/\\N/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\\h/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();

const parseCueBlocks = (text) => {
  const cues = [];
  text.split(/\n{2,}/).forEach((block) => {
    const lines = block.split('\n');
    const timeLine = lines.findIndex((line) => line.indexOf('-->') !== -1);
    if (timeLine === -1) return;

    const parts = lines[timeLine].split('-->');
    const start = toSeconds(parts[0]);
    const end = toSeconds(parts[1].trim().split(/\s+/)[0]);
    if (start === null || end === null) return;

    const body = cleanText(lines.slice(timeLine + 1).join('\n'));
    if (body) cues.push({ start, end, text: body });
  });
  return cues;
};

const parseAss = (text) => {
  const cues = [];
  let startCol = 1;
  let endCol = 2;
  let textCol = 9;

  text.split('\n').forEach((line) => {
    if (/^Format:/i.test(line) && /Start/i.test(line) && /Text/i.test(line)) {
      const cols = line.slice(line.indexOf(':') + 1).split(',').map((c) => c.trim().toLowerCase());
      startCol = cols.indexOf('start');
      endCol = cols.indexOf('end');
      textCol = cols.indexOf('text');
      return;
    }
    if (!/^Dialogue:/i.test(line)) return;

    const fields = line.slice(line.indexOf(':') + 1).split(',');
    const start = toSeconds(fields[startCol]);
    const end = toSeconds(fields[endCol]);
    if (start === null || end === null) return;

    // the text is the last column and may itself contain commas
    const body = cleanText(fields.slice(textCol).join(','));
    if (body) cues.push({ start, end, text: body });
  });
  return cues;
};

export function parseSubtitles(raw) {
  const text = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const isAss = /^\[Script Info\]/m.test(text) || /^Dialogue:/m.test(text);
  const cues = isAss ? parseAss(text) : parseCueBlocks(text);
  cues.sort((a, b) => a.start - b.start);
  return cues;
}
