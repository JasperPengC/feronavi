import {randomUUID} from "node:crypto";
import {rename,rm,writeFile} from "node:fs/promises";

export async function writeComposeOverride(path, document, write = writeFile) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await write(temporary, JSON.stringify(document), {mode:0o600,flag:"wx"});
    await rename(temporary,path);
  } finally {await rm(temporary,{force:true});}
}
