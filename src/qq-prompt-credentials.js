const credential = /^(?:[a-f0-9]{48}|[a-f0-9]{32})$/iu;
const credentialInText = /(?<![a-f0-9])(?:[a-f0-9]{48}|[a-f0-9]{32})(?![a-f0-9])/giu;
const wakeCredential = /(?:^|\n)(?:【(?:当前)?会话令牌(?:更新)?】|【生活参数工具令牌】[^\r\n]*?会话令牌)[^\S\r\n]*([a-f0-9]{48}|[a-f0-9]{32})(?![a-f0-9])/giu;
const scheduledCredential = /(?:^|\n)(?:发送方式：|4\) 想发文字时，)必须真的用工具发出去 —— 调用 qq_send_private_message，参数 userId 填 [^\r\n、]+、token 填 ([a-f0-9]{48}|[a-f0-9]{32})、message /giu;

function visitBlocks(blocks, visit) {
  for (const block of blocks) {
    visit(block);
    if (block.type === 'tool-result' && Array.isArray(block.content)) visitBlocks(block.content,visit);
  }
}

function toolCredential(block) {
  if (block.type !== 'tool-call' || typeof block.arguments !== 'string' ||
      !/(?:^|__)(?:qq|life)_[a-z0-9_]+$/u.test(block.name)) return undefined;
  try { return JSON.parse(block.arguments)?.token; }
  catch { return undefined; }
}

export function collectQqPromptCredentials(messages, knownCredentials = []) {
  const known = new Set();
  const remember = value => {
    if (typeof value === 'string' && credential.test(value)) known.add(value.toLowerCase());
  };
  knownCredentials.forEach(remember);
  for (const message of messages) {
    visitBlocks(message.content,block => {
      if (typeof block.text === 'string') {
        for (const match of block.text.matchAll(wakeCredential)) remember(match[1]);
        for (const match of block.text.matchAll(scheduledCredential)) remember(match[1]);
      }
      remember(toolCredential(block));
    });
  }
  return known;
}

// Identify values before projecting the request so later copies are removed even
// when their labeled source is absent from a replacement block.
export function createQqPromptCredentialRedactor(messages, knownCredentials = []) {
  const known = collectQqPromptCredentials(messages,knownCredentials);
  if (!known.size) return value => value;

  function redactText(value) {
    if (typeof value !== 'string') return value;
    return value.replace(credentialInText,match => known.has(match.toLowerCase()) ? '********' : match);
  }
  function redactBlocks(blocks) {
    let changed = false;
    const copies = blocks.map(block => {
      const text = redactText(block.text);
      const args = redactText(block.arguments);
      const content = block.type === 'tool-result' && Array.isArray(block.content) ? redactBlocks(block.content) : block.content;
      if (text === block.text && args === block.arguments && content === block.content) return block;
      changed = true;
      return {...block,...(text !== block.text ? {text} : {}),
        ...(args !== block.arguments ? {arguments:args} : {}),...(content !== block.content ? {content} : {})};
    });
    return changed ? copies : blocks;
  }
  return projection => {
    let changed = false;
    const copies = projection.map(message => {
      const content = redactBlocks(message.content);
      if (content === message.content) return message;
      changed = true;
      return {...message,content};
    });
    return changed ? copies : projection;
  };
}
