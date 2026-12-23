import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { mountPlanPresentation } from '../src/ui/plan-presentation.ts';

test('native markers are hidden only around a styled document and are restored on unload', async () => {
  const dom = new JSDOM('<main><div id="plain"><p>&lt;proposed_plan&gt;</p><p>Example</p><p>&lt;/proposed_plan&gt;</p></div><article><p id="open">&lt;proposed_plan&gt;</p><section data-aif-plan-document="true">Plan</section><p id="close">&lt;/proposed_plan&gt;</p></article></main>');
  for (const key of ['document', 'Node', 'MutationObserver']) Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as any)[key] });
  const dispose = mountPlanPresentation();
  try {
    assert.equal((document.getElementById('open') as HTMLElement).hidden, true);
    assert.equal((document.getElementById('close') as HTMLElement).hidden, true);
    assert.equal((document.querySelector('#plain p') as HTMLElement).hidden, false);
  } finally { dispose(); }
  assert.equal((document.getElementById('open') as HTMLElement).hidden, false);
  assert.equal((document.getElementById('close') as HTMLElement).hidden, false);
  dom.window.close();
});

test('internal @Handoff mention pills are hidden in sent chat messages, kept visible in composer, and restored on unload', () => {
  const handoffDraft = JSON.stringify({ kind: 'plugin', pluginId: 'aif-chat', itemId: 'handoff:draft/abc', label: 'Handoff' });
  const handoffThread = JSON.stringify({ kind: 'plugin', pluginId: 'aif-chat', itemId: 'handoff:thr_1/act_1', label: 'Handoff' });
  const aifManual = JSON.stringify({ kind: 'plugin', pluginId: 'aif-chat', itemId: 'aif-mode:project', label: 'AI Factory' });
  const otherPlugin = JSON.stringify({ kind: 'plugin', pluginId: 'github', itemId: 'issue:1', label: '#1' });
  const dom = new JSDOM(`
    <main>
      <div class="timeline">
        <span id="sent-draft" data-prompt-mention="true" data-prompt-mention-resource='${handoffDraft}'>Handoff</span>
        <span id="sent-thread" data-prompt-mention="true" data-prompt-mention-resource='${handoffThread}'>Handoff</span>
        <span id="sent-aif" data-prompt-mention="true" data-prompt-mention-resource='${aifManual}'>AI Factory</span>
        <span id="sent-other" data-prompt-mention="true" data-prompt-mention-resource='${otherPlugin}'>#1</span>
      </div>
      <div contenteditable="true" role="textbox">
        <span id="composer-pill" data-prompt-mention="true" data-prompt-mention-resource='${handoffDraft}'>Handoff</span>
      </div>
    </main>
  `);
  for (const key of ['document', 'HTMLElement', 'Node', 'MutationObserver']) {
    Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as any)[key] });
  }
  const dispose = mountPlanPresentation();
  try {
    const sentDraft = document.getElementById('sent-draft') as HTMLElement;
    const sentThread = document.getElementById('sent-thread') as HTMLElement;
    const sentAif = document.getElementById('sent-aif') as HTMLElement;
    const sentOther = document.getElementById('sent-other') as HTMLElement;
    const composerPill = document.getElementById('composer-pill') as HTMLElement;

    assert.equal(sentDraft.hidden, true);
    assert.equal(sentDraft.getAttribute('data-aif-hidden-handoff'), 'true');
    assert.equal(sentThread.hidden, true);
    assert.equal(sentThread.getAttribute('data-aif-hidden-handoff'), 'true');
    assert.equal(sentAif.hidden, false);
    assert.equal(sentAif.getAttribute('data-aif-hidden-handoff'), null);
    assert.equal(sentOther.hidden, false);
    assert.equal(composerPill.hidden, false, 'composer editor pill must remain visible');
    assert.equal(composerPill.getAttribute('data-aif-hidden-handoff'), null);
  } finally {
    dispose();
  }
  const restored = document.getElementById('sent-draft') as HTMLElement;
  assert.equal(restored.hidden, false);
  assert.equal(restored.getAttribute('data-aif-hidden-handoff'), null);
  dom.window.close();
});
