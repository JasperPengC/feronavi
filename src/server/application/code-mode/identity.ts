import { createHash } from "node:crypto";
import type { Actor } from "../../permission/actor.ts";
import { hashCodeJson } from "./json.ts";
/** Message namespace is host-created; the model cannot choose control identities. */
export const assistantCodeRequestId = (namespace: string, sequence: number) => createHash("sha256").update(`${namespace}:${sequence}`).digest("hex");
export function codeActorPolicyHash(actor: Actor) {
  return hashCodeJson({ memberId: actor.memberId, permissions: [...actor.permissions].sort(),
    grants: actor.grants.map(grant => ({ ...grant })).sort((a,b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    rolePermissions: [...(actor.rolePermissions ?? [])].map(([role, permissions]) => [role, [...permissions].sort()]).sort((a,b) => String(a[0]).localeCompare(String(b[0]))) });
}
