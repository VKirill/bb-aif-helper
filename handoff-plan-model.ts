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
  plan: text, plans: text, branch: text.nullable(), base: text.nullable(), prepared: z.boolean(), layout: z.enum(['classic','task-based']) });
export const planTaskSchema = z.object({ id: z.number().int().positive(), title: text, done: z.boolean(), files: z.array(text),
  dependsOn: z.array(z.number()), phase: z.number(), kind: z.enum(['code','commit','deploy']), source: text, detail: text });
export const documentSchema = z.object({ path: text, text: z.string() });
export const manifestSchema = z.object({ entry: text, version: text, format: text, documents: z.array(documentSchema).min(1),
  tasks: z.array(planTaskSchema).min(1), verification: text });
export type Destination = z.infer<typeof destinationSchema>;
export type Manifest = z.infer<typeof manifestSchema>;
export type PlanOptions = z.infer<typeof planOptions>;
export const evidenceSchema = z.object({ brief: planningInputSchema, request: z.string(), layout: destinationSchema.shape.layout });

export function reportBlock(label: string, value: string) {
  const match = value.trimEnd().match(new RegExp('(?:^|\\n)```' + label + '\\s*\\n([\\s\\S]*?)\\n```$'));
  if (!match) throw new Error('В отчёте отсутствует итоговый блок ' + label + '.');
  return JSON.parse(match[1]) as unknown;
}
