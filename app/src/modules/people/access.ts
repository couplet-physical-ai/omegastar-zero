export const canWritePeople = (permissions: readonly string[]): boolean => permissions.includes("people:write");

export const canAdminPeople = (permissions: readonly string[]): boolean => permissions.includes("people:admin");
