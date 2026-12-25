import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import Database from 'better-sqlite3';
import { frozenPluginMigrations } from '../src/storage/legacy-migrations.ts';
import { initHandoffCoreDb } from '../lib/handoff-core/seam/bindings.ts';
import { ensureRuntimeJournalTables } from '../lib/handoff-core/seam/call-journal.ts';
import { ensureHandoffServerTables } from '../src/handoff/handoff-server-bridge.ts';
import { ensureThreadBridgeTables } from '../lib/handoff-core/seam/thread-bridge.ts';
import { handoffErrorCategorySchema, type HandoffBlockInfo, type HandoffErrorCategory } from '../src/model.ts';
import { handoffBlockGuidance } from '../src/handoff/handoff-recovery-view.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function walkProductionTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      ent.name === 'node_modules' ||
      ent.name === 'dist' ||
      ent.name === '.git' ||
      ent.name === '.gitnexus' ||
      ent.name === 'tests' ||
      ent.name === '.ai-factory'
    ) {
      continue;
    }
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...walkProductionTsFiles(full));
    } else if (/\.(ts|tsx)$/.test(ent.name) && !ent.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

test('Graph Invariant 1: every static SQLite .prepare() statement across production code compiles against the live schema', () => {
  const db = new Database(':memory:');
  for (const sql of frozenPluginMigrations(false)) db.exec(sql);
  initHandoffCoreDb(db, 'ef2170dc22ed2b1714ea92132094e80b81b8d0a4');
  ensureRuntimeJournalTables(db);
  ensureHandoffServerTables(db);
  ensureThreadBridgeTables(db);

  const files = walkProductionTsFiles(REPO_ROOT);
  const failures: string[] = [];
  let checkedCount = 0;

  for (const file of files) {
    const relFile = path.relative(REPO_ROOT, file);
    const src = fs.readFileSync(file, 'utf8');
    const sf = ts.createSourceFile(relFile, src, ts.ScriptTarget.Latest, true);

    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        if (node.expression.name.text === 'prepare' && node.arguments.length >= 1) {
          const arg0 = node.arguments[0]!;
          let sql: string | null = null;
          if (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0)) {
            sql = arg0.text;
          } else if (ts.isTemplateExpression(arg0)) {
            let built = arg0.head.text;
            let dynamicIdentifier = false;
            for (const span of arg0.templateSpans) {
              const exprText = span.expression.getText(sf);
              if (/table|col|set|where|clause|order|sql|stmt|def/i.test(exprText)) {
                dynamicIdentifier = true;
              }
              built += '?' + span.literal.text;
            }
            if (!dynamicIdentifier) sql = built;
          }

          if (sql && /\b(SELECT|INSERT|UPDATE|DELETE|WITH|PRAGMA)\b/i.test(sql)) {
            checkedCount += 1;
            const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
            try {
              db.prepare(sql);
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              failures.push(`${relFile}:${line} -> ${msg} | ${sql.replace(/\s+/g, ' ').trim()}`);
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  db.close();
  assert.ok(checkedCount >= 200, `expected >= 200 SQL statements checked, got ${checkedCount}`);
  assert.deepEqual(failures, [], `Invalid SQLite queries found:\n${failures.join('\n')}`);
});

test('Graph Invariant 2: pure domain modules, UI bundle, and regex-free recovery view honor hard architectural boundaries', () => {
  const pureDomainFiles = [
    'src/workflow/workflow.ts',
    'src/workflow/basic-workflow.ts',
    'src/workflow/readiness.ts',
    'src/checks/gate.ts',
    'src/chat/suggestions.ts',
    'src/checks/check-history.ts',
    'src/checks/check-actions.ts',
    'src/project/versions.ts',
    'src/model.ts',
    'src/handoff/handoff-settings.ts',
    'src/handoff/handoff-recovery-view.ts',
    'src/workspace/workspace-path.ts',
    'src/plans/markdown-fences.ts',
    'src/chat/confirmation.ts',
    'src/plans/session-brief.ts',
    'src/workflow/project-preparation.ts',
    'src/ui/plan-presentation.ts',
    'src/plans/plan-series.ts',
    'src/workflow/aif-starter.ts',
  ];

  const forbiddenNodeModules = new Set([
    'fs',
    'fs/promises',
    'path',
    'child_process',
    'os',
    'crypto',
    'net',
    'http',
    'https',
    'worker_threads',
  ]);
  const isForbiddenServerTarget = (spec: string) =>
    /(?:^|\/)(?:server|host|reader|snapshot-cache|handoff-server-bridge)\.(?:ts|js)$/.test(spec);

  const violations: string[] = [];

  for (const relFile of pureDomainFiles) {
    const src = fs.readFileSync(path.join(REPO_ROOT, relFile), 'utf8');
    const sf = ts.createSourceFile(relFile, src, ts.ScriptTarget.Latest, true);

    const visit = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text;
        const isTypeOnly = Boolean(node.importClause?.isTypeOnly);
        if (spec.startsWith('node:') || forbiddenNodeModules.has(spec)) {
          violations.push(`${relFile}: forbidden Node import "${spec}"`);
        }
        if (!isTypeOnly && spec.startsWith('@get-bb/plugin-sdk')) {
          violations.push(`${relFile}: forbidden runtime @get-bb/plugin-sdk import "${spec}"`);
        }
        if (isForbiddenServerTarget(spec)) {
          violations.push(`${relFile}: forbidden server/host import "${spec}"`);
        }
      }
      if (
        relFile !== 'src/workspace/workspace-path.ts' &&
        ts.isPropertyAccessExpression(node) &&
        node.name.text === 'env' &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'process'
      ) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        violations.push(`${relFile}:${line}: forbidden process.env access in pure domain module`);
      }
      if (relFile === 'src/handoff/handoff-recovery-view.ts') {
        if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          violations.push(`${relFile}:${line}: regex literal is forbidden in handoff-recovery-view.ts`);
        }
        if (ts.isIdentifier(node) && node.text === 'RegExp') {
          const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          violations.push(`${relFile}:${line}: RegExp constructor is forbidden in handoff-recovery-view.ts`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  for (const uiFile of ['src/app.tsx', 'src/contract.ts']) {
    const src = fs.readFileSync(path.join(REPO_ROOT, uiFile), 'utf8');
    const sf = ts.createSourceFile(uiFile, src, ts.ScriptTarget.Latest, true);
    ts.forEachChild(sf, node => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text;
        if (spec.startsWith('node:') || forbiddenNodeModules.has(spec) || isForbiddenServerTarget(spec)) {
          violations.push(`${uiFile}: forbidden UI import "${spec}"`);
        }
      }
    });
  }

  assert.deepEqual(violations, [], `Architecture boundary violations:\n${violations.join('\n')}`);
});

test('Graph Invariant 3: every thread-scoped KV namespace written in src/server.ts is cleaned up in thread.deleted', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'src/server.ts'), 'utf8');
  const sf = ts.createSourceFile('src/server.ts', src, ts.ScriptTarget.Latest, true);

  const threadKvPrefixesWritten = new Set<string>();
  let threadDeletedBodyText = '';

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const exprText = node.expression.getText(sf);
      if (
        exprText === 'bb.events.on' &&
        node.arguments.length >= 2 &&
        ts.isStringLiteral(node.arguments[0]!) &&
        node.arguments[0]!.text === 'thread.deleted'
      ) {
        threadDeletedBodyText = node.arguments[1]!.getText(sf);
      }
      if (exprText.endsWith('storage.kv.set') && node.arguments.length >= 1) {
        const keyArg = node.arguments[0]!;
        if (ts.isTemplateExpression(keyArg) && keyArg.templateSpans.length === 1) {
          const head = keyArg.head.text;
          const spanExpr = keyArg.templateSpans[0]!.expression.getText(sf);
          const tail = keyArg.templateSpans[0]!.literal.text;
          if (
            head.endsWith(':') &&
            tail === '' &&
            /threadId|thread\.id|spawned\.id/i.test(spanExpr)
          ) {
            threadKvPrefixesWritten.add(head);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  assert.ok(threadDeletedBodyText.length > 0, 'thread.deleted handler must exist in src/server.ts');
  const missingCleanups: string[] = [];
  for (const prefix of threadKvPrefixesWritten) {
    if (!threadDeletedBodyText.includes(`\`${prefix}`)) {
      missingCleanups.push(prefix);
    }
  }
  assert.deepEqual(
    missingCleanups,
    [],
    `Thread-scoped KV namespaces written via kv.set but missing from thread.deleted cleanup: ${missingCleanups.join(', ')}`,
  );
});

test('Graph Invariant 4: all single-line <Input> placeholders fit 390px iPhone width (<= 30 chars) and Progress pins shrink-0', () => {
  const sampleBlock = (errorCategory: HandoffErrorCategory): HandoffBlockInfo => ({
    errorCategory,
    blockedFromStatus: 'verify',
    failedStage: 'verify-fix',
    failedRole: 'fixerModel',
    blockedReason: 'Verify remediation failed. The working tree may contain partial changes; inspect it before retrying. Automatic retry is disabled.',
    retryAfter: null,
    retryCount: 1,
    canRetry: true,
    canSwitchModel: true,
    dirtyFiles: [],
    branch: null,
    hungCommand: null,
    gateBlockers: [],
  });

  const longPlaceholders: string[] = [];
  for (const category of handoffErrorCategorySchema.options) {
    const guidance = handoffBlockGuidance(sampleBlock(category));
    if (guidance.commentPlaceholder && guidance.commentPlaceholder.length > 30) {
      longPlaceholders.push(`${category}: "${guidance.commentPlaceholder}" (${guidance.commentPlaceholder.length} chars)`);
    }
    assert.ok(
      !guidance.summary.includes('Verify remediation failed'),
      `raw English summary leaked for ${category}: ${guidance.summary}`,
    );
  }

  const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/app.tsx'), 'utf8');
  const sf = ts.createSourceFile('src/app.tsx', appSrc, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const visitJsx = (node: ts.Node) => {
    if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
      if (node.tagName.getText(sf) === 'Input') {
        for (const prop of node.attributes.properties) {
          if (
            ts.isJsxAttribute(prop) &&
            prop.name.getText(sf) === 'placeholder' &&
            prop.initializer &&
            ts.isStringLiteral(prop.initializer)
          ) {
            const text = prop.initializer.text;
            if (text.length > 30) {
              const line = sf.getLineAndCharacterOfPosition(prop.getStart()).line + 1;
              longPlaceholders.push(`src/app.tsx:${line}: "${text}" (${text.length} chars)`);
            }
          }
        }
      }
    }
    ts.forEachChild(node, visitJsx);
  };
  visitJsx(sf);

  assert.deepEqual(
    longPlaceholders,
    [],
    `Single-line <Input> placeholders exceeding 30 chars (clip on 390px iPhone @ 16px font):\n${longPlaceholders.join('\n')}`,
  );

  const progressSrc = fs.readFileSync(path.join(REPO_ROOT, 'components/ui/progress.tsx'), 'utf8');
  assert.ok(progressSrc.includes('shrink-0'), 'components/ui/progress.tsx must include shrink-0 to prevent CSS Flexbox min-height:0 collapse');
});
