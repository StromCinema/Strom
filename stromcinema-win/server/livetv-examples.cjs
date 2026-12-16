// Example playlists for testing Live TV (iptv-org's public lists, one per country). Left out of the builds for the stores:
// with STORE_BUILD on, livetv.cjs does not load this file at all, so the app has no ready-made third-party addresses.
'use strict';

const BASE = 'https://iptv-org.github.io/iptv/countries/';
const COUNTRIES = [
  'ad', 'ae', 'af', 'ag', 'al', 'am', 'ao', 'ar', 'at', 'au', 'aw', 'az', 'ba', 'bb', 'bd', 'be', 'bf', 'bg',
  'bh', 'bi', 'bj', 'bm', 'bn', 'bo', 'bq', 'br', 'bs', 'bw', 'by', 'bz', 'ca', 'cd', 'cf', 'cg', 'ch', 'ci',
  'cl', 'cm', 'cn', 'co', 'cr', 'cu', 'cv', 'cw', 'cy', 'cz', 'de', 'dj', 'dk', 'dm', 'do', 'dz', 'ec', 'ee',
  'eg', 'eh', 'er', 'es', 'et', 'fi', 'fj', 'fm', 'fo', 'fr', 'ga', 'ge', 'gf', 'gh', 'gl', 'gm', 'gn', 'gp',
  'gq', 'gr', 'gt', 'gu', 'gy', 'hk', 'hn', 'hr', 'ht', 'hu', 'id', 'ie', 'il', 'in', 'iq', 'ir', 'is', 'it',
  'jm', 'jo', 'jp', 'ke', 'kg', 'kh', 'km', 'kn', 'kp', 'kr', 'kw', 'kz', 'la', 'lb', 'lc', 'li', 'lk', 'lr',
  'lt', 'lu', 'lv', 'ly', 'ma', 'mc', 'md', 'me', 'mg', 'mk', 'ml', 'mm', 'mn', 'mo', 'mq', 'mr', 'mt', 'mu',
  'mv', 'mw', 'mx', 'my', 'mz', 'na', 'nc', 'ne', 'ng', 'ni', 'nl', 'no', 'np', 'nz', 'om', 'pa', 'pe', 'pf',
  'pg', 'ph', 'pk', 'pl', 'pr', 'ps', 'pt', 'py', 'qa', 'ro', 'rs', 'ru', 'rw', 'sa', 'sd', 'se', 'sg', 'si',
  'sk', 'sl', 'sm', 'sn', 'so', 'sr', 'st', 'sv', 'sx', 'sy', 'td', 'tg', 'th', 'tj', 'tl', 'tm', 'tn', 'tr',
  'tt', 'tw', 'tz', 'ua', 'ug', 'uk', 'us', 'uy', 'uz', 'va', 'vc', 've', 'vg', 'vi', 'vn', 'ws', 'xk', 'ye',
  'yt', 'za', 'zm', 'zw',
];

const playlistUrl = (code) => BASE + String(code).toLowerCase() + '.m3u';
const codeOfUrl = (url) => { const m = /^https:\/\/iptv-org\.github\.io\/iptv\/countries\/([a-z]{2})\.m3u$/.exec(String(url || '')); return m ? m[1] : ''; };

module.exports = { COUNTRIES, playlistUrl, codeOfUrl };
