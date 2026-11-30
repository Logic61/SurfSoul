import { normalizeUsage } from '../../../src/model-prices.js';

const bytes = value => typeof value === 'string' ? Buffer.byteLength(value) : 0;

function footprint({ messages, tools }) {
  const size = { messages: messages.length, tools: tools?.length ?? 0, textBytes: 0,
    toolTextBytes: 0, reasoningBytes: 0, toolArgumentsBytes: 0, images: 0 };
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'text') {
        const length = bytes(block.text);
        size.textBytes += length;
        if (message.role === 'tool') size.toolTextBytes += length;
      } else if (block.type === 'reasoning') size.reasoningBytes += bytes(block.text);
      else if (block.type === 'tool-call') size.toolArgumentsBytes += bytes(
        typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments));
      else if (block.type === 'image') size.images++;
    }
  }
  return size;
}

export function prepareBiliCompactionMetrics(input, projected, record) {
  if (typeof record !== 'function') return;
  try {
    const before = footprint(input);
    const after = input === projected ? before : footprint(projected);
    return (outcome, result) => {
      try {
        record({ outcome, before, projected: after,
          usage: result?.usage ? normalizeUsage(result.usage) : null });
      } catch { /* A diagnostic sink cannot change a compaction result. */ }
    };
  } catch { /* Ignore unsupported input shapes in diagnostics. */ }
}
