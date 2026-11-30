import { characterPaths } from '../../../src/character-persona.js';
import { createBiliMemory } from '../../../src/bili-memory.js';
import { biliPersonalActionQuestion } from '../../../src/bili-memory-evidence.js';
import { biliFrameReceiptVideo, biliFrameSourceId } from '../../../src/bili-frame-receipts.js';
import { findEffectiveMemorySources } from '../../../src/memory-source-index.js';
import { hasRestrictedMemorySource, localOnlyMemory } from '../../../src/memory-source-policy.js';
import { purposeSourcesAllowed } from '../../../src/purpose-engine.js';
import { resolveMemoryCardPaths } from './memory-engine.js';

export function createBiliActionReader() {
  let cached;
  return function readBiliAction(role, query, access, options) {
    if (!role?.id || !biliPersonalActionQuestion(query) || !access?.available ||
        access.memoryEnabled === false || access.biliEnabled === false || access.physicalRevision === 'absent') return null;
    if (cached?.id !== role.id || cached.epoch !== role.epoch) {
      const paths = characterPaths(role.id);
      cached = {
        id: role.id, epoch: role.epoch, memoryPaths: resolveMemoryCardPaths(paths.memoryDir),
        memory: createBiliMemory({stateDir:paths.biliDir,memoryCardFile:paths.memoryJson}),
      };
    }
    function readFrameReceipt(bvid) {
      const ids = [biliFrameSourceId(bvid),'bv:'+bvid];
      if (!purposeSourcesAllowed(ids.map(id=>'memory|'+id),access)) return '';
      try {
        const records = findEffectiveMemorySources(cached.memoryPaths,ids,{boundedArchive:true});
        for (const record of records.values()) {
          if (biliFrameReceiptVideo(record) === bvid && !record.manual && !record.private &&
            !record.sensitive && !localOnlyMemory(record) && (!record.audience || record.audience === 'any') &&
            !hasRestrictedMemorySource(access.refs,record)) return record.sourceId;
        }
        return '';
      } catch {
        return '';
      }
    }
    const action = cached.memory.actionRecallProjection(query,{...options,readFrameReceipt});
    if (!action) return null;
    const sourceRefs = action.sourceIds.flatMap(id=>['bili|'+id,'memory|'+id]);
    return purposeSourcesAllowed(sourceRefs,access) ? {text:action.text,sourceRefs} : null;
  };
}
