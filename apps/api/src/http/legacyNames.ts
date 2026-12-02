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
