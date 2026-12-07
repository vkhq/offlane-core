// SPDX-License-Identifier: GPL-3.0-or-later
// Tidies a copied link: takes out the parameters sites add to follow where a
// visit came from, and nothing else. Which parameters those are is data, at
// the top. No Electron, Node or React imports, so main, the launcher page
// and the unit tests all load it.
import { asWebLink } from '../urls';

/** Parameters that only ever follow a visit, on any site. Lower case. */
export const TRACKING_PARAMS: readonly string[] = [
  // Advertising clicks.
  'fbclid',
  'gclid',
  'gclsrc',
  'dclid',
  'gbraid',
  'wbraid',
  'msclkid',
  'twclid',
  'ttclid',
  'yclid',
  'li_fat_id',
  'epik',
  'rb_clickid',
  'wickedid',
  'srsltid',
  // Mailings.
  'mc_eid',
  'mc_cid',
  'mkt_tok',
  '_hsenc',
  '_hsmi',
  '__hssc',
  '__hstc',
  '__hsfp',
  'hsctatracking',
  'oly_anon_id',
  'oly_enc_id',
  'vero_id',
  'vero_conv',
  'ml_subscriber',
  'ml_subscriber_hash',
  // Shared from an app, and analytics passed from page to page.
  'igshid',
  'igsh',
  'ref_src',
  'ref_url',
  's_cid',
  '_openstat',
  '_ga',
  '_gl',
];

/** The same, for every parameter that starts with one of these. */
export const TRACKING_PREFIXES: readonly string[] = [
  'utm_',
  'mtm_',
  'pk_',
  'hsa_',
];

/** Sites and the parameters that follow a visit only there: elsewhere the
 *  same name may be one the page needs. A site covers the hosts under it;
 *  a name ending in `*` is the start of one. Lower case. */
export const SITE_PARAMS: readonly {
  sites: readonly string[];
  params: readonly string[];
}[] = [
  {
    sites: ['youtube.com', 'youtu.be', 'youtube-nocookie.com'],
    params: ['si', 'feature', 'pp'],
  },
  { sites: ['spotify.com'], params: ['si', 'nd'] },
  { sites: ['twitter.com', 'x.com'], params: ['s', 't', 'ref'] },
  {
    sites: ['tiktok.com'],
    params: ['_r', '_t', 'is_from_webapp', 'is_copy_url', 'sender_device'],
  },
  { sites: ['reddit.com'], params: ['share_id', 'ref', 'ref_source', 'rdt'] },
  {
    sites: ['linkedin.com'],
    params: ['trk', 'trackingid', 'refid', 'lipi'],
  },
  {
    sites: ['facebook.com', 'instagram.com'],
    params: ['mibextid', '__tn__', '__cft__*', '__xts__*'],
  },
  {
    sites: [
      'amazon.com',
      'amazon.co.uk',
      'amazon.de',
      'amazon.fr',
      'amazon.it',
      'amazon.es',
      'amazon.nl',
      'amazon.ca',
      'amazon.in',
      'amazon.co.jp',
      'amazon.com.au',
    ],
    params: ['ref', 'ref_', 'pf_rd_*', 'pd_rd_*', 'content-id', 'qid', 'sr'],
  },
  {
    sites: ['ebay.com', 'ebay.co.uk', 'ebay.de'],
    params: ['mkevt', 'mkcid', 'mkrid', 'campid', 'toolid', 'customid'],
  },
  {
    sites: ['google.com', 'google.co.uk', 'google.de', 'google.fr'],
    params: [
      'ved',
      'ei',
      'sxsrf',
      'sca_esv',
      'gs_lcrp',
      'gs_lp',
      'sclient',
      'aqs',
      'rlz',
      'uact',
      'iflsig',
    ],
  },
  { sites: ['bing.com'], params: ['cvid', 'form'] },
  {
    sites: ['aliexpress.com'],
    params: ['spm', 'scm', 'pvid', 'algo_pvid', 'algo_exp_id'],
  },
  { sites: ['medium.com'], params: ['source'] },
];

/** Whether `name` is listed, as itself or by its start. */
const listed = (name: string, params: readonly string[]) =>
  params.some((param) =>
    param.endsWith('*') ? name.startsWith(param.slice(0, -1)) : name === param,
  );

/** Whether a parameter of this name, on this host, only follows a visit. */
export function isTracking(name: string, host: string): boolean {
  const lower = name.toLowerCase();
  if (TRACKING_PARAMS.includes(lower)) return true;
  if (TRACKING_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true;
  return SITE_PARAMS.some(
    ({ sites, params }) =>
      sites.some((site) => host === site || host.endsWith(`.${site}`)) &&
      listed(lower, params),
  );
}

/** A parameter's name as the site reads it; as written, if that can't be
 *  worked out. */
function nameOf(pair: string): string {
  const written = pair.split('=', 1)[0].replace(/\+/g, ' ');
  try {
    return decodeURIComponent(written);
  } catch {
    return written;
  }
}

/**
 * What `text` is with its tracking parameters gone, if it is just one web
 * link that has some; else null. The rest is left as it was written, the
 * spaces around it too: what is kept isn't rewritten, reordered or encoded
 * again.
 */
export function tidyLink(text: string): string | null {
  if (!asWebLink(text)) return null;
  const link = text.trim();
  const hash = link.indexOf('#');
  const beforeHash = hash < 0 ? link : link.slice(0, hash);
  const mark = beforeHash.indexOf('?');
  if (mark < 0) return null;
  const host = new URL(link).hostname.toLowerCase().replace(/\.$/, '');
  const pairs = beforeHash.slice(mark + 1).split('&');
  const kept = pairs.filter((pair) => !isTracking(nameOf(pair), host));
  if (kept.length === pairs.length) return null;
  // With none left, the question mark goes too.
  const query = kept.some(Boolean) ? `?${kept.join('&')}` : '';
  const tidied =
    beforeHash.slice(0, mark) + query + (hash < 0 ? '' : link.slice(hash));
  const start = text.indexOf(link);
  return text.slice(0, start) + tidied + text.slice(start + link.length);
}
