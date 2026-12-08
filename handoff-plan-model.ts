import { z } from 'zod';

const text = z.string().trim().min(1);
const quote = z.object({ seq: z.number().int().positive(), quote: text });
export const planningInputSchema = z.object({
  slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(50),
  goal: text, constraints: z.array(text), criteria: z.array(text), outOfScope: z.array(text),
  decisions: z.array(quote.extend({ decision: text })), references: z.array(quote),
  facts: z.array(text), proposals: z.array(text), unknowns: z.array(text), research: text.nullable(),
  reconciliation: z.boolean(),
});
export const briefSchema = planningInputSchema.extend({ criteria: z.array(text).min(1) });
export type Brief = z.infer<typeof briefSchema>;
export const planOptions = z.object({ runId: z.string().uuid(), mode: z.enum(['fast','full','ultra']), slug: briefSchema.shape.slug,
  git: z.boolean(), createBranch: z.boolean(), baseBranch: text, prefix: z.string(), sourceBranch: text.nullable() });
export const destinationSchema = z.object({ checkout: text, artifact: text, exists: z.boolean(), entry: text,
  plan: text, plans: text, branch: text.nullable(), base: text.nullable(), prepared: z.boolean(), layout: z.enum(['classic','task-based']),
  adopted: z.boolean().optional() });
export const planTaskSchema = z.object({ id: z.number().int().positive(), title: text, done: z.boolean(), files: z.array(text),
  dependsOn: z.array(z.number()), phase: z.number(), kind: z.enum(['code','commit','deploy']), source: text, detail: text });
export const documentSchema = z.object({ path: text, text: z.string() });
export const manifestSchema = z.object({ entry: text, version: text, format: text, documents: z.array(documentSchema).min(1),
  tasks: z.array(planTaskSchema).min(1), verification: text });
export type Destination = z.infer<typeof destinationSchema>;
export type Manifest = z.infer<typeof manifestSchema>;
export type PlanOptions = z.infer<typeof planOptions>;
export const evidenceSchema = z.object({ brief: planningInputSchema, request: z.string(), layout: destinationSchema.shape.layout, adopted: z.boolean().optional() });

const CYRILLIC_TRANSLIT: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'zh', з: 'z', и: 'i', й: 'y',
  к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f',
  х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

/** Generate a clean ASCII kebab-case plan slug (matching lee-to/aif-handoff planPath.ts) up to 48 chars. */
export function slugifyPlanTitle(raw: string): string {
  const cleaned = raw
    .replace(/^\s*(?:@handoff\b\s*)+/i, '')
    .replace(/^\s*(?:\/|\$)aif-(?:implement|plan|fix|explore)\b(?:\s+(?:fast|full|ultra))?\s*/i, '')
    .replace(/\.md\b/gi, '')
    .toLowerCase();
  const translit = [...cleaned].map(ch => CYRILLIC_TRANSLIT[ch] ?? ch).join('');
  return translit
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
}

function cleanPlanToken(raw: string): string | null {
  const cleaned = raw.trim().replace(/^[@`"'(\[]+/, '').replace(/[)\].,;:`"']+$/, '').trim();
  if (!cleaned || cleaned.startsWith('-') || /^https?:\/\//i.test(cleaned)) return null;
  if (cleaned.includes('..') || cleaned.startsWith('/')) return null;
  return cleaned;
}

/** Extract an explicit existing-plan reference from an owner Handoff request (e.g. `/aif-implement foo.md` or `.ai-factory/plans/foo`). */
export function extractRequestedPlanRef(request: string): string | null {
  const stripped = request.replace(/^\s*(?:@handoff\b\s*)+/i, '').trim();
  if (!stripped) return null;
  const slashImpl = /^(?:\/|\$)aif-implement\b[ \t]+([^\s\n]+)/i.exec(stripped);
  if (slashImpl) return cleanPlanToken(slashImpl[1]);
  const verbPlan = /^(?:реализуй|выполни|запусти|сделай|implement|execute|run)\s+(?:готовый\s+|существующий\s+|existing\s+)?(?:план|plan)\s+([^\s\n,;:]+)/i.exec(stripped);
  if (verbPlan) return cleanPlanToken(verbPlan[1]);
  const directPath = /^@?(\.ai-factory\/(?:plans\/[^\s\n,;:]+|PLAN\.md))(?:\s|$)/i.exec(stripped);
  if (directPath) return cleanPlanToken(directPath[1]);
  return null;
}

export function reportBlock(label: string, value: string) {
  const match = value.trimEnd().match(new RegExp('(?:^|\\n)```' + label + '\\s*\\n([\\s\\S]*?)\\n```$'));
  if (!match) throw new Error('В отчёте отсутствует итоговый блок ' + label + '.');
  return JSON.parse(match[1]) as unknown;
}
