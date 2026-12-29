// SPDX-License-Identifier: MIT
import {readFile, writeFile} from 'node:fs/promises';
const path = process.argv[2];
const js = await readFile(path,'utf8');
const anchor = '      state = inspectInstanceReuse(bytes, module, sharedMemory);';
if (!js.includes(anchor)) throw Error('source drift');
await writeFile(path, js.replace(anchor, anchor + `
      if (stats.skippedUnsafe + stats.micCandidates < 2) {
        const cursor = {offset:8,end:bytes.length};
        const sections = [];
        while (cursor.offset < bytes.length) {
          const id = bytes[cursor.offset++];
          const size = readUleb(bytes,cursor);
          sections.push([id,size,id===6||id===7 ? Array.from(bytes.slice(cursor.offset,cursor.offset+Math.min(size,14))) : null]);
          skipBytes(cursor,size);
        }
        console.log('MIC_SHAPE',JSON.stringify({resetMIC,boundTailTable,sharedMemory,owned,state,sections,imports:WebAssembly.Module.imports(module)}));
      }`));
