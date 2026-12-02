import type { Request, RequestHandler } from 'express';

// T-32 (expand and contract): the public API used to call a department a "client". Until the removal commit both
// spellings are accepted, so no caller breaks. Everything that exists only for the old spelling lives here or is
// marked `legacy`, so removing it later is a deletion, not a hunt. See docs/201/T-32-expand-and-contract.md.

/** The two spellings of one request field. Both are optional so each is validated as sent (error keys stay truthful). */
export interface DepartmentIdNames {
  departmentId?: string | undefined;
  /** @deprecated legacy name of `departmentId` */
  clientId?: string | undefined;
}

export interface DepartmentIdsNames {
  departmentIds?: string[] | undefined;
  /** @deprecated legacy name of `departmentIds` */
  clientIds?: string[] | undefined;
}

/** True unless the caller sent BOTH names (any choice between two values would hide a bug in the caller). */
export const notBothId = (o: DepartmentIdNames) =>
  !(o.departmentId !== undefined && o.clientId !== undefined);
export const notBothIds = (o: DepartmentIdsNames) =>
  !(o.departmentIds !== undefined && o.clientIds !== undefined);

export const BOTH_ID_MESSAGE = 'Send either departmentId or clientId (deprecated), not both';
export const BOTH_IDS_MESSAGE = 'Send either departmentIds or clientIds (deprecated), not both';

/** After validation: keep only the new name, so nothing below the HTTP layer ever sees `clientId`. */
export function toDepartmentId<T extends DepartmentIdNames>({
  clientId,
  departmentId,
  ...rest
}: T): Omit<T, 'clientId' | 'departmentId'> & { departmentId: string | undefined } {
  return { ...rest, departmentId: departmentId ?? clientId };
}

export function toDepartmentIds<T extends DepartmentIdsNames>({
  clientIds,
  departmentIds,
  ...rest
}: T): Omit<T, 'clientIds' | 'departmentIds'> & { departmentIds: string[] | undefined } {
  return { ...rest, departmentIds: departmentIds ?? clientIds };
}

/** The fixed set of deprecated names we can detect on a request. Also the only values the metric label can take. */
export const LEGACY_NAMES = ['path:/clients', 'field:clientId', 'field:clientIds'] as const;
export type LegacyName = (typeof LEGACY_NAMES)[number];

/** Which deprecated names does this request use? Looks at the path and at the top-level keys of the query and body. */
export function legacyNamesUsed(req: Pick<Request, 'path' | 'query' | 'body'>): LegacyName[] {
  const used: LegacyName[] = [];
  if (
    /^\/(admin\/)?clients(\/|$)/.test(req.path) ||
    /^\/admin\/users\/[^/]+\/clients$/.test(req.path)
  )
    used.push('path:/clients');
  const keys = new Set([
    ...Object.keys(req.query ?? {}),
    ...(req.body && typeof req.body === 'object' ? Object.keys(req.body) : []),
  ]);
  if (keys.has('clientId')) used.push('field:clientId');
  if (keys.has('clientIds')) used.push('field:clientIds');
  return used;
}

/**
 * Says so, on the wire, whenever a caller uses an old name: a `Deprecation` header (with a link to the docs) and one count
 * per name. Response FIELDS cannot be detected this way (a response is not a caller's choice); for those the web app's
 * TypeScript types are the check.
 */
export const deprecatedNames =
  (count: (name: LegacyName) => void): RequestHandler =>
  (req, res, next) => {
    const used = legacyNamesUsed(req);
    if (used.length > 0) {
      res.setHeader('Deprecation', 'true');
      res.append('Link', '</api/docs>; rel="deprecation"');
      for (const name of used) count(name);
    }
    next();
  };
