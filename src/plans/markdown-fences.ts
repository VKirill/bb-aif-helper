export const shellFence = /^([ \t]*)((`|~)\3{2,})[ \t]*([^ \t\r\n]*)[^\r\n]*\r?\n([\s\S]*?)^[ \t]*\2\3*[ \t]*\r?$/gm;

/** Replace non-newline characters inside fenced code blocks with spaces to preserve line numbers. */
export function markdownOutsideFences(markdown: string): string {
  return markdown.replace(shellFence, block => block.replace(/[^\r\n]/g, ' '));
}

const RECEIPT_START = '<!-- aif:commit-receipt:start';
const RECEIPT_END = '<!-- aif:commit-receipt:end';
const MAX_RECEIPT_TAG_TAIL = 512;

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
        continue;
      }
      bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

export interface CommitReceiptStripperResult {
  text: string;
  keptBytes: number;
  strippedBlocks: number;
  exceeded: boolean;
  unterminatedReceipt: boolean;
  error: string | null;
}

/**
 * Streaming stripper for AI Factory `<!-- aif:commit-receipt:start ... -->...<!-- aif:commit-receipt:end ... -->`
 * blocks (which can embed multi-megabyte base64 file manifests on a single line).
 * Keeps memory bounded by `maxKeptBytes` plus a tiny marker tail across chunk boundaries.
 */
export function createCommitReceiptStripper(maxKeptBytes: number) {
  let inReceipt = false;
  let tail = '';
  let keptBytes = 0;
  let strippedBlocks = 0;
  let exceeded = false;
  const out: string[] = [];

  const emit = (segment: string): boolean => {
    if (!segment) return true;
    keptBytes += utf8ByteLength(segment);
    if (keptBytes > maxKeptBytes) {
      exceeded = true;
      return false;
    }
    out.push(segment);
    return true;
  };

  return {
    push(chunk: string): boolean {
      if (exceeded || !chunk) return !exceeded;
      let buf = tail + chunk;
      tail = '';
      while (buf.length > 0) {
        if (!inReceipt) {
          const startIdx = buf.indexOf(RECEIPT_START);
          if (startIdx >= 0) {
            if (!emit(buf.slice(0, startIdx))) return false;
            const closeIdx = buf.indexOf('-->', startIdx + RECEIPT_START.length);
            if (closeIdx >= 0) {
              inReceipt = true;
              strippedBlocks += 1;
              buf = buf.slice(closeIdx + 3);
              continue;
            }
            const rest = buf.slice(startIdx);
            if (rest.length > MAX_RECEIPT_TAG_TAIL) {
              if (!emit(rest)) return false;
              return true;
            }
            tail = rest;
            return true;
          }
          const keepTail = RECEIPT_START.length - 1;
          if (buf.length > keepTail) {
            if (!emit(buf.slice(0, buf.length - keepTail))) return false;
            tail = buf.slice(buf.length - keepTail);
          } else {
            tail = buf;
          }
          return true;
        }
        const endIdx = buf.indexOf(RECEIPT_END);
        if (endIdx >= 0) {
          const closeIdx = buf.indexOf('-->', endIdx + RECEIPT_END.length);
          if (closeIdx >= 0) {
            inReceipt = false;
            buf = buf.slice(closeIdx + 3);
            if (!emit('\n')) return false;
            continue;
          }
          const rest = buf.slice(endIdx);
          if (rest.length > MAX_RECEIPT_TAG_TAIL) {
            // Malformed unclosed end marker: keep discarding as receipt body
            tail = '';
            return true;
          }
          tail = rest;
          return true;
        }
        const keepTail = RECEIPT_END.length - 1;
        tail = buf.length > keepTail ? buf.slice(buf.length - keepTail) : buf;
        return true;
      }
      return true;
    },
    finish(): CommitReceiptStripperResult {
      const unterminatedReceipt = !exceeded && (inReceipt || tail.includes(RECEIPT_START));
      if (!exceeded && !unterminatedReceipt && tail) {
        emit(tail);
      }
      tail = '';
      const error = unterminatedReceipt
        ? 'Незакрытый блок aif:commit-receipt в файле плана (отсутствует закрывающий маркер aif:commit-receipt:end).'
        : null;
      return {
        text: exceeded || unterminatedReceipt ? '' : out.join(''),
        keptBytes,
        strippedBlocks,
        exceeded,
        unterminatedReceipt,
        error,
      };
    },
  };
}
