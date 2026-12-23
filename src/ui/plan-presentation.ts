function isHandoffTranscriptPill(node: Element): boolean {
  if (node.closest('[contenteditable="true"], [role="textbox"]')) return false;
  const raw = node.getAttribute('data-prompt-mention-resource');
  if (!raw) return false;
  try {
    const resource = JSON.parse(raw) as { kind?: unknown; pluginId?: unknown; itemId?: unknown };
    return resource.kind === 'plugin'
      && resource.pluginId === 'aif-chat'
      && typeof resource.itemId === 'string'
      && resource.itemId.startsWith('handoff:')
      && !resource.itemId.startsWith('handoff:factory/');
  } catch {
    return false;
  }
}

/** Hide native plan markers around our styled document and internal @Handoff pills in sent chat messages. */
export function mountPlanPresentation() {
  const changed = new Map<HTMLElement, { hidden: boolean; owner: Element }>();
  const hiddenPills = new Map<HTMLElement, boolean>();
  const scan = () => {
    for (const [node, saved] of changed) if (!saved.owner.isConnected) { node.hidden = saved.hidden; changed.delete(node); }
    for (const [node, prevHidden] of hiddenPills) {
      if (!node.isConnected || !isHandoffTranscriptPill(node)) {
        node.hidden = prevHidden;
        node.removeAttribute('data-aif-hidden-handoff');
        hiddenPills.delete(node);
      }
    }
    for (const plan of document.querySelectorAll('[data-aif-plan-document]')) {
      let parent = plan.parentElement;
      for (let level = 0; parent && level < 5; level++, parent = parent.parentElement) {
        const children = Array.from(parent.children);
        const open = children.find(node => node.tagName === 'P' && node.textContent?.trim() === '<proposed_plan>');
        const close = children.find(node => node.tagName === 'P' && node.textContent?.trim() === '</proposed_plan>');
        if (!open || !close || !(open.compareDocumentPosition(plan) & Node.DOCUMENT_POSITION_FOLLOWING)
          || !(plan.compareDocumentPosition(close) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
        for (const node of [open, close] as HTMLElement[]) {
          if (!changed.has(node)) changed.set(node, { hidden: node.hidden, owner: plan });
          node.hidden = true;
        }
        break;
      }
    }
    for (const pill of document.querySelectorAll('[data-prompt-mention="true"]')) {
      if (!(pill instanceof HTMLElement) || !isHandoffTranscriptPill(pill)) continue;
      if (!hiddenPills.has(pill)) hiddenPills.set(pill, pill.hidden);
      pill.hidden = true;
      pill.setAttribute('data-aif-hidden-handoff', 'true');
    }
  };
  const observer = new MutationObserver(scan);
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  scan();
  return () => {
    observer.disconnect();
    for (const [node, saved] of changed) node.hidden = saved.hidden;
    changed.clear();
    for (const [node, prevHidden] of hiddenPills) {
      node.hidden = prevHidden;
      node.removeAttribute('data-aif-hidden-handoff');
    }
    hiddenPills.clear();
  };
}
