import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

const blog = defineCollection({
  loader: glob({ pattern: '**/*.{md,mdx}', base: './src/content/blog' }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    pubDate: z.coerce.date(),
    createdAt: z.coerce.date().optional(),
    updatedDate: z.coerce.date().optional(),
    category: z.string().default('AI 툴'),
    tags: z.array(z.string()).default([]),
    coverNodes: z.array(z.string()).optional(),
    draft: z.boolean().default(false),
    faq: z
      .array(
        z.object({
          question: z.string(),
          answer: z.string(),
        })
      )
      .optional(),
    sources: z
      .array(
        z.object({
          title: z.string(),
          url: z.string(),
        })
      )
      .optional(),
    captureGuides: z
      .array(
        z.object({
          url: z.string(),
          area: z.string(),
          caption: z.string().optional(),
          filename: z.string(),
          insertAfterHeading: z.string(),
        })
      )
      .optional(),
    infographic: z
      .object({
        metrics: z
          .array(
            z.object({
              label: z.string(),
              score: z.number().min(0).max(100),
              value: z.string(),
            })
          )
          .optional(),
        pros: z.array(z.string()).optional(),
        cons: z.array(z.string()).optional(),
        picks: z
          .array(
            z.object({
              audience: z.string(),
              recommendation: z.string(),
            })
          )
          .optional(),
      })
      .optional(),
  }),
});

export const collections = { blog };
