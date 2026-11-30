import ogs from 'open-graph-scraper';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export interface OgMetadata {
  og_url: string | null;
  og_title: string | null;
  og_description: string | null;
  og_image: string | null;
}

const EMPTY: OgMetadata = { og_url: null, og_title: null, og_description: null, og_image: null };

function isPrivateIp(ip: string): boolean {
  if (ip.includes(':')) {
    const v6 = ip.toLowerCase();
    return (
      v6 === '::1' ||
      v6 === '::' ||
      v6.startsWith('fc') ||
      v6.startsWith('fd') ||
      v6.startsWith('fe80') ||
      v6.startsWith('::ffff:')
    );
  }
  const [a, b] = ip.split('.').map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/**
 * Evita SSRF: o servidor só busca URLs http(s) que resolvem para IPs públicos.
 * (Não cobre DNS rebinding; para isso seria preciso fixar o IP resolvido na conexão.)
 */
async function isSafeUrl(raw: string): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;

  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return false;

  try {
    const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
    return addresses.every((a) => !isPrivateIp(a.address));
  } catch {
    return false;
  }
}

export async function extractOpenGraph(content: string): Promise<OgMetadata> {
  const match = content.match(/(https?:\/\/[^\s]+)/g);
  if (!match) return EMPTY;

  const targetUrl = match[0];

  if (!(await isSafeUrl(targetUrl))) return EMPTY;

  try {
    const { result, error } = await ogs({
      url: targetUrl,
      timeout: 3000,
      fetchOptions: {
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; ForumBot/1.0)' },
      },
    });

    if (error || !result.success) {
      return { ...EMPTY, og_url: targetUrl };
    }

    const image = result.ogImage && result.ogImage.length > 0 ? result.ogImage[0].url : null;

    return {
      og_url: targetUrl,
      og_title: result.ogTitle ?? null,
      og_description: result.ogDescription ?? null,
      og_image: image,
    };
  } catch {
    return { ...EMPTY, og_url: targetUrl };
  }
}
