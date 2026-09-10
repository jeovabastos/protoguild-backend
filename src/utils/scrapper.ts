import ogs from 'open-graph-scraper';

export interface OgMetadata {
  og_url: string | null;
  og_title: string | null;
  og_description: string | null;
  og_image: string | null;
}

export async function extractOpenGraph(content: string): Promise<OgMetadata> {
  const urlRegex = /(https?:\/\/[^\s]+)/g;
  const match = content.match(urlRegex);

  if (!match) {
    return { og_url: null, og_title: null, og_description: null, og_image: null };
  }

  const targetUrl = match[0];

  try {
    const { result, error } = await ogs({
      url: targetUrl,
      timeout: 3000,
      // Em versões recentes, passamos os headers dentro de fetchOptions
      fetchOptions: {
        headers: {
          'user-agent': 'Mozilla/5.0 (compatible; ForumBot/1.0)',
        },
      },
    });

    if (error || !result.success) {
      return { og_url: targetUrl, og_title: null, og_description: null, og_image: null };
    }

    const image = result.ogImage && result.ogImage.length > 0 ? result.ogImage[0].url : null;

    return {
      og_url: targetUrl,
      og_title: result.ogTitle ?? null,
      og_description: result.ogDescription ?? null,
      og_image: image,
    };
  } catch (err) {
    return { og_url: targetUrl, og_title: null, og_description: null, og_image: null };
  }
}