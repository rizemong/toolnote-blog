import { getCollection } from 'astro:content';

export async function GET() {
  const posts = (await getCollection('blog'))
    .filter((p) => !p.data.draft)
    .sort((a, b) => {
      const aTime = (a.data.createdAt ?? a.data.pubDate).valueOf();
      const bTime = (b.data.createdAt ?? b.data.pubDate).valueOf();
      return bTime - aTime;
    })
    .map((p) => ({
      slug: p.id,
      title: p.data.title,
      description: p.data.description,
      category: p.data.category,
      tags: p.data.tags || [],
      pubDate: p.data.pubDate.toISOString().slice(0, 10),
    }));

  return new Response(JSON.stringify(posts), {
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}
